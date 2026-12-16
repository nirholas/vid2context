import { readFileSync } from 'node:fs';
import {
  type AudioInput,
  clearCooldowns,
  compareTranscripts,
  type Env,
  formatters,
  Registry,
  type Segment,
  speechFamily,
  transcribe,
  type VideoContext,
  type VideoRef,
} from '@vid2context/core';
import { type Route, replayFetch, testContext } from '@vid2context/core/testing';
import { sttProvider as cloudflareStt, parseDeepgram, parseTurbo } from '@vid2context/provider-cloudflare-ai';
import { beforeEach, describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const CF = '../../../providers/cloudflare-ai/test/fixtures/';
// Real recordings of the Apollo clip by two unrelated models (providers/cloudflare-ai/test/fixtures/README.md).
const whisperApollo = read(`${CF}whisper-large-v3-turbo.apollo.json`);
const nova3Apollo = read(`${CF}nova-3.apollo.diarize.json`);
const badToken = read(`${CF}error-bad-token.json`);
// Real output for a noisy Mandarin clip (fixtures/cross-check/README.md).
type Pair = { whisper: Segment[]; sensevoice: string };
const clean = JSON.parse(read('./fixtures/cross-check/clean-speech.json')) as Record<string, Pair>;
const zh = JSON.parse(read('./fixtures/cross-check/zh-noisy-clip.json')) as Pair;

const apollo = new Uint8Array(readFileSync(new URL('../../../tests/fixtures/media/apollo11-small-step.mp3', import.meta.url)));
const audio: AudioInput = { kind: 'bytes', data: apollo, mimeType: 'audio/mpeg', filename: 'apollo11-small-step.mp3' };
const ref: VideoRef = {
  input: 'apollo11-small-step.mp3',
  platform: 'file',
  kind: 'video',
  id: 'file:apollo11-small-step',
  nativeId: 'apollo11-small-step',
};
const RUN = 'https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/';
const ENV: Env = { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_API_TOKEN: 'cf-test-token' };
const NOVA3 = 'stt/cloudflare/@cf/deepgram/nova-3';
const WHISPER = 'stt/cloudflare/@cf/openai/whisper-large-v3-turbo';
const registry = new Registry([cloudflareStt], 'node');
const route = (model: string, response: Route['response']): Route => ({
  method: 'POST',
  url: (u) => u.href.startsWith(RUN + model),
  response,
});
const both = () =>
  replayFetch([route('openai/whisper-large-v3-turbo', { body: whisperApollo }), route('deepgram/nova-3', { body: nova3Apollo })]);

beforeEach(() => clearCooldowns());

describe('compareTranscripts', () => {
  it('lists the garbled lines of a Mandarin clip and leaves the lines both models heard alone', () => {
    const cmp = compareTranscripts(zh.whisper, [{ text: zh.sensevoice }]);
    expect(cmp?.doubtful.map((d) => [d.text, d.heard])).toEqual([
      ['我抽着后来的家周眼槽', '我抽着过懒的加收眼草'],
      ['整个空间我的房间都吵红红', '整个冬天，我的房间都愁红红'],
      ['因为我真的把所有光链都拉上了', '因为我真的把所有窗面都拉上了'],
      ['我带着你安', '不再做平安'],
      ['两年后你会死我的大夫吧', '两年后，你恢复我的大资吧'],
    ]);
    expect(cmp?.agreement).toBe(0.75);
  });

  it.each(['en', 'ja', 'ko', 'zh'])(
    'raises no alarm on clean speech (%s), where the models spell numbers differently',
    (lang) => {
      const pair = clean[lang] as Pair;
      const cmp = compareTranscripts(pair.whisper, [{ text: pair.sensevoice }]);
      expect(cmp?.doubtful).toEqual([]);
      expect(cmp?.agreement).toBeGreaterThan(0.9);
    },
  );

  it.each([
    ['二零二六年', '2026年'],
    ['五十块', '50块'],
    ['一百二十三个', '123个'],
    ['十五分', '15分'],
    ['at nine', 'at 9'],
  ])('reads %s and %s as the same words', (a, b) => {
    expect(compareTranscripts([{ startSec: 0, endSec: 1, text: a }], [{ text: b }])).toEqual({ agreement: 1, doubtful: [] });
  });

  it('flags the misheard "limb" (Armstrong said LM) in the Apollo recording', () => {
    const a = parseTurbo(JSON.parse(whisperApollo).result).segments;
    const b = parseDeepgram(JSON.parse(nova3Apollo).result, false).segments;
    expect(compareTranscripts(a, b)?.doubtful[0]).toMatchObject({
      text: "I'm going to step off the limb now.",
      heard: "I'm gonna step off the land now",
    });
  });

  it('ignores case, punctuation and line breaks', () => {
    const a = parseTurbo(JSON.parse(whisperApollo).result).segments;
    const flat = a.map((s) => s.text.toUpperCase().replace(/[.,]/g, '')).join(' ');
    expect(compareTranscripts(a, [{ text: flat }])).toEqual({ agreement: 1, doubtful: [] });
  });

  it('does not compare Traditional with Simplified characters, or anything with an empty reading', () => {
    const hans = [{ startSec: 0, endSec: 2, text: '这个时候我们还没来' }];
    expect(compareTranscripts(hans, [{ text: '這個時候我們還沒來' }])).toBeUndefined();
    expect(compareTranscripts(hans, [{ text: '...' }])).toBeUndefined();
  });
});

describe('speechFamily', () => {
  it('treats every Whisper as one family and other designs as their own', () => {
    const whispers = ['@cf/openai/whisper', 'whisper-large-v3-turbo', 'Systran/faster-whisper-large-v3', 'whisper-1'];
    expect(new Set(whispers.map(speechFamily))).toEqual(new Set(['whisper']));
    expect(speechFamily('@cf/deepgram/nova-3')).toBe('deepgram');
    expect(speechFamily('voxtral-mini-transcribe-3')).toBe('voxtral');
  });
});

describe('transcribe with a second opinion', () => {
  it('asks a rung of another family, keeps the transcript as it was and lists the doubtful lines', async () => {
    const fetch = both();
    const { transcript, attempts } = await transcribe(registry, ref, audio, {}, testContext({ env: ENV, fetch }));

    expect(transcript.producer).toBe(WHISPER);
    expect(transcript.segments).toEqual(parseTurbo(JSON.parse(whisperApollo).result).segments);
    expect(transcript.check).toMatchObject({ producer: NOVA3, model: '@cf/deepgram/nova-3' });
    expect(transcript.check?.doubtful).toHaveLength(2);
    expect(attempts.map((a) => [a.id, a.outcome, a.reason])).toEqual([
      [WHISPER, 'ok', undefined],
      [NOVA3, 'ok', 'cross-check'],
    ]);
    // The second model is asked for the language the first one heard.
    expect(fetch.calls[1]?.url).toContain('language=en');
  });

  it('puts the warning in the context pack and Markdown, above the transcript', async () => {
    const { transcript, attempts } = await transcribe(registry, ref, audio, {}, testContext({ env: ENV, fetch: both() }));
    const context: VideoContext = { metadata: { ref, title: 'Apollo 11', chapters: [] }, transcript, attempts };
    for (const id of ['pack', 'markdown']) {
      const doc = formatters[id]?.render(context, {}) ?? '';
      expect(doc).toContain('- Accuracy check: a second speech model (@cf/deepgram/nova-3) agrees on 53% of the words');
      expect(doc).toContain('> Two speech models heard 2 lines of this audio differently.');
      expect(doc).toContain(
        '> - [0:03] "I\'m going to step off the limb now.", the other model heard "I\'m gonna step off the land now"',
      );
      expect(doc.indexOf('> Two speech models')).toBeLessThan(doc.lastIndexOf('step off the limb'));
    }
    const unchecked = { ...context, transcript: { ...transcript, check: undefined } };
    expect(formatters.pack?.render(unchecked, {})).toContain('- Accuracy check: none');
  });

  it('keeps the transcript when the second model fails', async () => {
    const fetch = replayFetch([
      route('openai/whisper-large-v3-turbo', { body: whisperApollo }),
      route('deepgram/nova-3', { status: 401, body: badToken }),
    ]);
    const { transcript, attempts } = await transcribe(registry, ref, audio, {}, testContext({ env: ENV, fetch }));
    expect(transcript.segments).toHaveLength(2);
    expect(transcript.check).toBeUndefined();
    expect(attempts.at(-1)).toMatchObject({ id: NOVA3, outcome: 'error' });
    expect(attempts.at(-1)?.detail).toMatch(/^cross-check: /);
  });

  it.each([
    ['stt.check is false', { stt: { check: false } }, {}],
    ['the audio is longer than VID2CONTEXT_STT_CHECK_MAX_SEC', {}, { VID2CONTEXT_STT_CHECK_MAX_SEC: '10' }],
    ['VID2CONTEXT_STT_CHECK_MAX_SEC is 0', {}, { VID2CONTEXT_STT_CHECK_MAX_SEC: '0' }],
    ['the caller pinned one rung', { chain: { only: [WHISPER] } }, {}],
  ])('sends the audio once when %s', async (_why, opts, env) => {
    const fetch = both();
    const { transcript } = await transcribe(registry, ref, audio, opts, testContext({ env: { ...ENV, ...env }, fetch }));
    expect(transcript.check).toBeUndefined();
    expect(fetch.calls).toHaveLength(1);
  });
});
