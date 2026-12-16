import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  attemptsOf,
  clearCooldowns,
  getVideoContext,
  MemoryStorage,
  Registry,
  render,
  summarizeFrameAttempts,
  Vid2ContextError,
  type VideoContext,
  type VideoFile,
  type VideoRung,
  type VisualNote,
} from '../src/index.ts';
import { testContext } from '../src/testing.ts';

const real = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../tests/fixtures/contexts/youtube-jNQXAC9IVRw.json'), 'utf8'),
) as VideoContext;

const note = (atSec: number, kind: VisualNote['kind'], text: string): VisualNote => ({
  atSec,
  kind,
  text,
  producer: 'video/t/m',
});
const seen = [note(2, 'action', 'He stands in front of the elephants.'), note(5, 'mood', 'Casual, a little shy.')];

type Understand = VideoRung['understand'];

/** The real metadata and captions of "Me at the zoo" behind a registry whose video model and frame reader the test decides. */
function setup(o: { understand?: Understand; frames?: () => Promise<VisualNote[]>; captions?: boolean }) {
  const calls = { opened: 0, closed: 0, asked: [] as Parameters<Understand>[1][] };
  const rung: VideoRung = {
    id: 'video/t/m',
    provider: 't',
    service: 't',
    model: 'm',
    tier: 'free',
    priority: 1,
    quality: 3,
    capabilities: [],
    requires: [],
    supports: () => true,
    understand: (ref, opts, ctx) => {
      calls.asked.push(opts);
      return (o.understand as Understand)(ref, opts, ctx);
    },
  };
  const registry = new Registry(
    [
      {
        id: 's',
        kind: 'source',
        name: 's',
        runtimes: ['node'],
        match: () => real.metadata.ref,
        getMetadata: async () => real.metadata,
      },
      {
        id: 'c',
        kind: 'captions',
        name: 'c',
        runtimes: ['node'],
        supports: () => true,
        getCaptions: async () => (o.captions === false ? null : real.transcript),
      },
      { id: 't', kind: 'video', name: 't', runtimes: ['node'], rungs: () => (o.understand ? [rung] : []) },
    ],
    'node',
    o.frames
      ? {
          openVideo: async (): Promise<VideoFile> => {
            calls.opened++;
            return {
              durationSec: 19,
              hasAudio: true,
              async *clips() {},
              readFrames: async () => ({ notes: (await o.frames?.()) ?? [], attempts: [] }),
              close: async () => {
                calls.closed++;
              },
            };
          },
        }
      : {},
  );
  const watch = (opts = {}) => getVideoContext(registry, 'jNQXAC9IVRw', { mode: 'video', ...opts }, testContext());
  return { registry, calls, watch };
}

const fails: Understand = async () => {
  throw new Vid2ContextError('upstream', 'busy');
};

beforeEach(clearCooldowns);

describe('video mode', () => {
  it('keeps the captions as the transcript and adds what was seen', async () => {
    const { watch, calls } = setup({ understand: async () => ({ visual: seen, model: 'm' }) });
    const c = await watch();
    expect(c.transcript.origin).toBe('creator-captions');
    expect(c.visual).toEqual(seen);
    expect(calls.asked[0]?.transcript).toBe(false);
  });

  it('asks the model for a transcript when there are no captions', async () => {
    const transcript = { ...real.transcript, origin: 'video-model' as const };
    const { watch, calls } = setup({ captions: false, understand: async () => ({ visual: seen, transcript, model: 'm' }) });
    expect((await watch()).transcript.origin).toBe('video-model');
    expect(calls.asked[0]?.transcript).toBe(true);
  });

  it('reads frames when no model could watch, opening the video once and always closing it', async () => {
    const { watch, calls } = setup({
      understand: async (_ref, opts) => {
        await opts.openMedia?.();
        throw new Vid2ContextError('upstream', 'busy');
      },
      frames: async () => [note(0, 'ocr', 'San Diego Zoo')],
    });
    expect((await watch()).visual?.[0]?.text).toBe('San Diego Zoo');
    expect(calls).toMatchObject({ opened: 1, closed: 1 });
  });

  it('says what is wrong with a file that cannot be read, instead of asking for a key', async () => {
    const { watch } = setup({
      frames: async () => {
        throw new Vid2ContextError('unavailable', 'This file is not a video.', { hint: 'Check that it plays.' });
      },
    });
    await expect(watch()).rejects.toMatchObject({ code: 'all-rungs-failed', hint: 'Check that it plays.' });
  });

  it('does not open the video when a model watched it by link', async () => {
    const { watch, calls } = setup({ understand: async () => ({ visual: seen, model: 'm' }), frames: async () => [] });
    await watch();
    expect(calls.opened).toBe(0);
  });

  it('fails instead of passing off a plain transcript as a watched video', async () => {
    const err = await setup({ understand: fails })
      .watch()
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'all-rungs-failed', stage: 'video' });
    expect(attemptsOf(err).some((a) => a.id === 'video/t/m' && a.outcome === 'error')).toBe(true);
    const none = await setup({})
      .watch()
      .catch((e) => e);
    expect(none).toMatchObject({ code: 'no-provider', stage: 'video' });
    expect(none.hint).toContain('GEMINI_API_KEY');
  });

  it('says so when a key was rejected, whatever failed after it', async () => {
    const { watch } = setup({
      understand: async () => {
        throw new Vid2ContextError('auth', 'bad key', { status: 400 });
      },
      frames: async () => [],
    });
    const err = await watch().catch((e) => e);
    expect(err).toMatchObject({ code: 'auth', stage: 'video' });
    expect(err.message).toContain('video/t/m was rejected');
  });

  it('returns the notes of a silent clip, which has no transcript to give', async () => {
    const c = await setup({ captions: false, understand: async () => ({ visual: seen, model: 'm' }) }).watch();
    expect(c.transcript).toMatchObject({ origin: 'video-model', segments: [] });
    expect(c.visual).toHaveLength(2);
  });

  it('says in the attempts which part was not watched', async () => {
    const { watch } = setup({ understand: async () => ({ visual: seen, model: 'm', warnings: ['Not watched: 0:10 to 0:19.'] }) });
    expect((await watch()).attempts).toContainEqual(expect.objectContaining({ stage: 'video', reason: 'partial' }));
  });

  it('does not give out the empty transcript of a video watched while speech-to-text was busy', async () => {
    const storage = new MemoryStorage();
    const gap = (reason: string): VideoContext => ({
      ...real,
      visual: seen,
      transcript: { ...real.transcript, origin: 'video-model', segments: [] },
      attempts: [{ id: 'stt/t/m', stage: 'stt', outcome: 'error', reason }],
    });
    const { watch } = setup({ understand: async () => ({ visual: seen, model: 'm' }) });
    await storage.putContext(gap('rate-limited-429'));
    expect((await watch({ storage })).transcript.segments).toEqual([]);
    expect((await watch({ storage, mode: 'auto' })).transcript.segments.length).toBeGreaterThan(0);
    // A clip with nothing to hear stays as it is.
    await storage.putContext(gap('empty'));
    expect((await watch({ storage, mode: 'auto' })).visual).toEqual(seen);
  });

  it('watches a video the library only has a transcript of, then reuses the notes', async () => {
    const storage = new MemoryStorage();
    await storage.putContext(real);
    const { watch, calls } = setup({ understand: async () => ({ visual: seen, model: 'm' }) });
    await watch({ storage });
    await watch({ storage });
    expect(calls.asked).toHaveLength(1);
  });
});

describe('notes in the output', () => {
  const watched = { ...real, visual: seen };

  it('shows them in text, markdown and pack without asking', () => {
    for (const format of ['text', 'markdown', 'pack']) {
      const out = render(watched, format, {});
      expect(out, format).toContain('Seen and heard');
      expect(out, format).toContain('in front of the elephants');
      expect(render(watched, format, { includeVisual: false }), format).not.toContain('elephants.');
    }
  });

  it('leaves the output of a video that was not watched alone', () => {
    expect(render(real, 'text', {})).not.toMatch(/On screen|Seen and heard/);
  });
});

it('reports frames per reader, not one line per frame', () => {
  const a = { id: 'visual/x', stage: 'visual' as const, outcome: 'ok' as const, ms: 10 };
  expect(summarizeFrameAttempts([a, a, a])).toEqual([{ ...a, detail: '3 frames', ms: 30 }]);
});
