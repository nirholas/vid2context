import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearCooldowns, Vid2ContextError, type VideoClip, type VideoFile, type VideoRef } from '@vid2context/core';
import { replayFetch, testContext } from '@vid2context/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import provider, {
  buildChatBody,
  buildGeminiBody,
  clearVideoCatalog,
  geminiError,
  isPrivateBase,
  offsetFor,
  parseTime,
  rankFreeVideoModels,
  readAnswer,
  watchPieces,
  watchPrompt,
  watchSchema,
  windowsFor,
} from '../src/index.ts';

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
const catalog = JSON.parse(fixture('openrouter.models.json')).data;
const RECORDED = Date.parse('2026-12-16T00:00:00Z') / 1000;

const youtube: VideoRef = {
  input: 'jNQXAC9IVRw',
  platform: 'youtube',
  kind: 'video',
  id: 'youtube:jNQXAC9IVRw',
  nativeId: 'jNQXAC9IVRw',
  url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
};
const file: VideoRef = { input: '/v.mp4', platform: 'file', kind: 'video', id: 'file:1', nativeId: '1', url: 'file:///v.mp4' };
const clip: VideoClip = { startSec: 0, endSec: 8, video: new Uint8Array([1, 2, 3]), audio: new Uint8Array([4, 5]) };
const from = { producer: 'video/x/m', label: 'x', hears: true };

const rungs = (env: Record<string, string> = {}) => provider.rungs(env);
const enabled = (env: Record<string, string>) => rungs(env).filter((r) => r.isEnabled?.(env));

beforeEach(() => {
  clearCooldowns();
  clearVideoCatalog();
});

describe('which models are offered', () => {
  it('shows every service, all off without a key', () => {
    expect(new Set(rungs().map((r) => r.service))).toEqual(new Set(['gemini', 'custom', 'openrouter', 'nvidia']));
    expect(enabled({})).toEqual([]);
  });

  it('turns each one on with its own key, free first', () => {
    expect(enabled({ GEMINI_API_KEY: 'k' }).map((r) => r.id)).toEqual([
      'video/gemini/gemini-4-hydrogen',
      'video/gemini/gemini-3.8-flash',
      'video/gemini/gemini-3.5-flash-lite',
    ]);
    expect(enabled({ OPENROUTER_API_KEY: 'k' }).map((r) => [r.id, r.tier])).toEqual([['video/openrouter/free-auto', 'free']]);
    expect(enabled({ NVIDIA_API_KEY: 'k' })[0]?.capabilities).toContain('audio');
  });

  it('names the key each rung needs, so a caller can send their own with one request', () => {
    const names = new Set(
      rungs()
        .filter((r) => r.tier !== 'local')
        .flatMap((r) => r.requires),
    );
    expect(names).toEqual(new Set(['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'NVIDIA_API_KEY']));
  });

  it('counts a model the user picks on OpenRouter as paid unless it is a free one', () => {
    const env = { OPENROUTER_API_KEY: 'k', OPENROUTER_VIDEO_MODEL: 'google/gemini-4-hydrogen,google/gemma-4-31b-it:free' };
    expect(enabled(env).map((r) => r.tier)).toEqual(['paid', 'free']);
  });

  it('treats a custom server as local only when the video stays on this machine or network', () => {
    const tier = (VIDEO_BASE_URL: string) => enabled({ VIDEO_BASE_URL, VIDEO_MODEL: 'm' })[0]?.tier;
    expect(tier('http://localhost:8000/v1')).toBe('local');
    expect(tier('http://192.168.1.20:8000/v1')).toBe('local');
    expect(tier('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe('paid');
    expect(isPrivateBase('http://10.evil.example/v1')).toBe(false);
  });

  it('lets only Gemini take a YouTube link where the file cannot be opened', () => {
    const can = rungs().filter((r) => r.supports(youtube, { media: false }));
    expect(new Set(can.map((r) => r.service))).toEqual(new Set(['gemini']));
    expect(rungs().some((r) => r.supports(file, { media: false }))).toBe(false);
    expect(rungs().every((r) => r.supports(file, { media: true }))).toBe(true);
  });
});

describe('OpenRouter free models', () => {
  it('picks only free models that take video, those that hear first', () => {
    const ranked = rankFreeVideoModels(catalog, RECORDED);
    expect(ranked).toHaveLength(5);
    expect(ranked.every((m) => m.id.endsWith(':free'))).toBe(true);
    expect(ranked.map((m) => m.hears)).toEqual([true, true, false, false, false]);
  });

  it('reports a rejected key and does not try it on the next model', async () => {
    const env = { OPENROUTER_API_KEY: 'bad' };
    const fetch = replayFetch([
      { url: /\/models$/, response: { body: fixture('openrouter.models.json') } },
      { url: /chat\/completions$/, response: { status: 401, body: fixture('openrouter.bad-key.401.json') } },
    ]);
    const rung = enabled(env)[0];
    const err = await rung
      ?.understand(file, { openMedia: async () => media([clip]) }, testContext({ env, fetch }))
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'auth' });
    expect(fetch.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('refuses a video that would take too many requests before sending anything', async () => {
    const env = { OPENROUTER_API_KEY: 'k' };
    const fetch = replayFetch([]);
    const long = { ...media([clip]), durationSec: 3600 };
    const err = await enabled(env)[0]
      ?.understand(file, { openMedia: async () => long }, testContext({ env, fetch }))
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'too-large' });
    expect(fetch.calls).toEqual([]);
  });
});

function media(clips: VideoClip[]): VideoFile {
  return {
    durationSec: clips.at(-1)?.endSec ?? 0,
    hasAudio: true,
    async *clips() {
      yield* clips;
    },
    readFrames: async () => ({ notes: [], attempts: [] }),
    close: async () => {},
  };
}

describe('requests', () => {
  it('gives Gemini the link itself and asks for a stretch only when the video is longer than one', () => {
    const link = { fileUri: youtube.url as string };
    const whole = JSON.stringify(buildGeminiBody(link, { startSec: 0, endSec: 19 }, { durationSec: 19 }, {}));
    expect(whole).toContain(youtube.url);
    expect(whole).not.toContain('videoMetadata');
    expect(whole).not.toContain('mediaResolution');
    const part = JSON.stringify(buildGeminiBody(link, { startSec: 1800, endSec: 3600 }, { durationSec: 4000 }, {}));
    expect(part).toContain('"startOffset":"1800s","endOffset":"3600s"');
    expect(part).toContain('MEDIA_RESOLUTION_LOW');
  });

  it('sends the sound the way each server takes it', () => {
    const separate = buildChatBody({ model: 'm', sound: 'audio-part' }, clip, {});
    expect(JSON.stringify(separate.body)).toContain('"type":"input_audio"');
    const inside = buildChatBody({ model: 'm', sound: 'in-video' }, clip, {});
    expect(inside.body).toMatchObject({ mm_processor_kwargs: { use_audio_in_video: true } });
    const llama = JSON.stringify(buildChatBody({ model: 'm', sound: 'none', llamaCpp: true }, clip, {}).body);
    expect(llama).toContain('"type":"input_video"');
    expect(llama).toContain('json_schema');
  });

  it('never asks a model that cannot hear about sound, speech or tone of voice', () => {
    const silent = buildChatBody({ model: 'm', sound: 'audio-part' }, { ...clip, audio: undefined }, { transcript: true });
    expect(silent.hears).toBe(false);
    const prompt = watchPrompt({ hears: false, transcript: true });
    expect(prompt).not.toContain('- sound:');
    expect(prompt).not.toContain('"transcript"');
    expect(JSON.stringify(watchSchema({ hears: false, transcript: true }))).not.toMatch(/sound|transcript/);
  });
});

describe('errors', () => {
  it('tells a bad Gemini key from a bad request, which are both a 400', () => {
    expect(geminiError(400, fixture('gemini.bad-key.400.json'), 'g').code).toBe('auth');
    expect(geminiError(400, fixture('gemini.unknown-field.400.json'), 'g').code).toBe('upstream');
  });

  it('maps a rejected NVIDIA key', async () => {
    const env = { NVIDIA_API_KEY: 'bad' };
    const fetch = replayFetch([{ url: /nvidia/, response: { status: 403, body: fixture('nvidia.bad-key.403.json') } }]);
    const err = await enabled(env)[0]
      ?.understand(file, { openMedia: async () => media([clip]) }, testContext({ env, fetch }))
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'auth' });
  });
});

// The answers below are in the shape this package asks for (src/prompt.ts). They are not recordings of any service.
describe('reading an answer', () => {
  const answer = (notes: unknown[], extra = {}) => JSON.stringify({ notes, ...extra });

  it('reads the ways models write a time', () => {
    expect(['1:05', '01:02:03', '75s', 75, '[0:07]'].map(parseTime)).toEqual([65, 3723, 75, 75, 7]);
    expect(['soon', '1:2:3:4', -1, null].map(parseTime)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('keeps notes in order and drops times outside the video, empty text and repeats', () => {
    const text = `\`\`\`json\n${answer([
      { at: '0:12', kind: 'action', text: 'He points at the elephants.' },
      { at: '0:01', kind: 'mood', text: 'Relaxed.' },
      { at: '0:12', kind: 'action', text: 'He points at the elephants.' },
      { at: '4:00', kind: 'action', text: 'Not in a 19 second video.' },
      { at: '0:03', kind: 'ocr', text: '  ' },
      { at: '0:15', kind: 'vibe', text: 'An unknown kind.' },
    ])}\n\`\`\``;
    const { notes } = readAnswer(text, { startSec: 0, endSec: 19 }, from);
    expect(notes.map((n) => [n.atSec, n.kind])).toEqual([
      [1, 'mood'],
      [12, 'action'],
      [15, 'description'],
    ]);
  });

  it('places a later stretch right whether the model counted from its start or from the start of the video', () => {
    const w = { startSec: 1800, endSec: 3600 };
    expect(offsetFor([5, 900, 1700], w)).toBe(1800);
    expect(offsetFor([1805, 2700, 3500], w)).toBe(0);
    const at = (t: string) => readAnswer(answer([{ at: t, kind: 'action', text: 'x' }]), w, from).notes[0]?.atSec;
    expect(at('0:05')).toBe(1805);
    expect(at('30:05')).toBe(1805);
  });

  it('ignores sound and speech from a model that was not given any', () => {
    const text = answer([{ at: '0:01', kind: 'sound', text: 'Birdsong.' }], { transcript: [{ at: '0:01', text: 'Hello' }] });
    expect(readAnswer(text, { startSec: 0, endSec: 9 }, { ...from, hears: false })).toEqual({ notes: [], segments: [] });
  });

  it('ends each spoken line before the next one starts', () => {
    const text = answer([], {
      language: 'en',
      transcript: [
        { at: '0:00', text: 'one two three four five six' },
        { at: '0:02', text: 'done' },
      ],
    });
    const { segments } = readAnswer(text, { startSec: 0, endSec: 19 }, from);
    expect(segments.map((s) => [s.startSec, s.endSec])).toEqual([
      [0, 2],
      [2, 3],
    ]);
  });
});

describe('long videos', () => {
  const o = { ref: youtube, rungId: 'video/x/m', model: 'm', transcript: true, durationSec: 3600 };
  const note = (atSec: number) => ({ atSec, kind: 'action' as const, text: 'x', producer: 'p' });
  const said = { startSec: 0, endSec: 1, text: 'hi' };

  it('covers the whole length without gaps', () => {
    expect(windowsFor(4000, 1800).map((w) => [w.startSec, w.endSec])).toEqual([
      [0, 1800],
      [1800, 3600],
      [3600, 4000],
    ]);
  });

  it('keeps what was watched when a later stretch fails, says what is missing, and gives no half transcript', async () => {
    const watch = async (w: { startSec: number }) => {
      if (w.startSec > 0) throw new Vid2ContextError('rate-limited', 'quota');
      return { notes: [note(3)], segments: [said] };
    };
    const res = await watchPieces(windowsFor(3600, 1800), watch, o, testContext());
    expect(res.visual).toHaveLength(1);
    expect(res.transcript).toBeUndefined();
    expect(res.warnings?.[0]).toContain('30:00 to 1:00:00');
  });

  it('fails when the first stretch fails or nothing was noticed, so the next model gets its turn', async () => {
    const broken = async () => Promise.reject(new Vid2ContextError('rate-limited', 'quota'));
    await expect(watchPieces(windowsFor(60, 1800), broken, o, testContext())).rejects.toMatchObject({ code: 'rate-limited' });
    const blank = async () => ({ notes: [], segments: [said] });
    await expect(watchPieces(windowsFor(60, 1800), blank, o, testContext())).rejects.toMatchObject({ code: 'upstream' });
  });
});
