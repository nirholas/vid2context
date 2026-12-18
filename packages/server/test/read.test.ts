import type { VideoContext } from '@vid2context/core';
import { describe, expect, it } from 'vitest';
import { isReadPath, joinLines, renderReadPage, splitParts, videoUrlFromPath } from '../src/routes/read.ts';
import { calls, makeApp, sharedContext } from './helpers.ts';

const ZOO = 'https://youtu.be/jNQXAC9IVRw';

describe('GET /read (readable links for Grok)', () => {
  it('returns the transcript as plain text with timestamps and instructions', async () => {
    const { app } = makeApp();
    const res = await app.request(`/read?url=${encodeURIComponent(ZOO)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    const body = await res.text();
    expect(body).toMatch(/^# Me at the zoo/);
    expect(body).toContain('## Transcript');
    expect(body).toMatch(/\[0:0\d\] /);
    expect(body).toContain('https://www.youtube.com/watch?v=jNQXAC9IVRw&t=<seconds>s');
    expect(body).toContain('cite moments as [m:ss]');
  });

  it('takes the video URL as a path, repairing a collapsed https:/ and keeping its own query', async () => {
    const { app, fetch } = makeApp();
    const res = await app.request('/read/https:/www.youtube.com/watch?v=jNQXAC9IVRw');
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/^# Me at the zoo/);
    expect(calls(fetch, /timedtext\?v=jNQXAC9IVRw/)).toBeGreaterThan(0);
  });

  it('uses captions only, even when asked for speech-to-text, unless VID2CONTEXT_READ_STT=1', async () => {
    const { app, fetch } = makeApp();
    const res = await app.request(`/read?url=${encodeURIComponent(ZOO)}&mode=stt`);
    expect(res.status).toBe(200);
    expect(calls(fetch, /audio\/transcriptions/)).toBe(0);
  });

  it('answers a readable text error, not JSON, for a video it cannot read', async () => {
    const { app } = makeApp();
    const res = await app.request('/read?url=xxxxxxxxxxx');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const body = await res.text();
    expect(body).toContain('vid2context could not read this video');
    expect(body).toContain('Do not guess what the video says');
  });

  it('serves the landing page at /grok and at /read without a url', async () => {
    const { app } = makeApp();
    for (const path of ['/grok', '/read']) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Give Grok any video');
      expect(html).toContain('http://localhost/mcp');
      expect(html).toContain('http://localhost/read?url=');
    }
  });
});

describe('read page rendering', () => {
  const zoo = sharedContext('youtube-jNQXAC9IVRw.json');

  it('joins short caption segments into lines', () => {
    const lines = joinLines([
      { startSec: 0, endSec: 1, text: 'a' },
      { startSec: 1, endSec: 2, text: ' b ' },
      { startSec: 40, endSec: 41, text: 'c' },
    ]);
    expect(lines).toEqual([
      { startSec: 0, text: 'a b' },
      { startSec: 40, text: 'c' },
    ]);
  });

  it('splits long transcripts into parts', () => {
    expect(splitParts(['aaaa', 'bbbb', 'cccc'], 10)).toEqual([['aaaa', 'bbbb'], ['cccc']]);
    expect(splitParts([], 10)).toEqual([[]]);
  });

  it('links every other part and puts chapters only on part 1', () => {
    const segments = Array.from({ length: 200 }, (_, i) => ({
      startSec: i * 31,
      endSec: i * 31 + 30,
      text: `line ${i} `.repeat(8),
    }));
    const ctx: VideoContext = {
      ...zoo,
      metadata: { ...zoo.metadata, chapters: [{ title: 'Start', startSec: 0 }] },
      transcript: { ...zoo.transcript, segments },
    };
    const selfUrl = 'https://vid2context.com/read?url=x';
    const one = renderReadPage(ctx, { part: 1, partChars: 4_000, selfUrl });
    expect(one).toContain('## Chapters');
    expect(one).toMatch(/## Transcript, part 1 of \d+ \(0:00 to /);
    expect(one).toContain(`${selfUrl}&part=2`);
    const two = renderReadPage(ctx, { part: 2, partChars: 4_000, selfUrl });
    expect(two).not.toContain('## Chapters');
    expect(two).toContain(`${selfUrl}&part=1`);
    const all = renderReadPage(ctx, { part: 'all', partChars: 4_000, selfUrl });
    expect(all).not.toContain('part 1 of');
    expect(all).toContain('line 199');
  });

  it('parses /read/<url> paths', () => {
    expect(videoUrlFromPath('https://x.test/read/https://youtu.be/abc?t=5&part=2')).toEqual({
      video: 'https://youtu.be/abc?t=5',
      own: new URLSearchParams('part=2'),
    });
    expect(videoUrlFromPath('https://x.test/read/youtu.be%2Fabc')?.video).toBe('youtu.be/abc');
    expect(videoUrlFromPath('https://x.test/read/')).toBeNull();
    expect(isReadPath('/read')).toBe(true);
    expect(isReadPath('/read/https://a')).toBe(true);
    expect(isReadPath('/grok')).toBe(true);
    expect(isReadPath('/reader')).toBe(false);
  });
});
