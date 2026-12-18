/**
 * The X reply bot. YouTube answers are real recordings (helpers.ts). The X API
 * answers are written from X's documented response shapes (GET
 * /2/users/:id/mentions, POST /2/tweets), not recordings: no bot account
 * existed when this was written. Replace them with recordings after the first
 * live run (see integrations/grok/README.md, owner checklist D).
 */
import { createContext, MemoryKv } from '@vid2context/core';
import { replayFetch } from '@vid2context/core/testing';
import { describe, expect, it } from 'vitest';
import { botsRoutes } from '../src/http.ts';
import {
  NO_VIDEO_TEXT,
  oauth1Header,
  oauthEncode,
  pollX,
  replyText,
  videoCandidates,
  type XMentions,
  xConfig,
} from '../src/x.ts';
import { testRegistry, youtubeRoutes } from './helpers.ts';

const ENV = {
  X_BOT_CONSUMER_KEY: 'ck',
  X_BOT_CONSUMER_SECRET: 'cs',
  X_BOT_ACCESS_TOKEN: 'at',
  X_BOT_ACCESS_SECRET: 'as',
  X_BOT_USER_ID: '999',
  X_BOT_POLL_SECRET: 'poll-secret',
};

describe('OAuth 1.0a signing', () => {
  it("matches X's documented example signature", async () => {
    // developer.x.com "Creating a signature" example (consumer, token, nonce and timestamp from the docs).
    const header = await oauth1Header(
      'POST',
      'https://api.twitter.com/1.1/statuses/update.json?include_entities=true',
      {
        consumerKey: 'xvz1evFS4wEEPTGEFPHBog',
        consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
        accessToken: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
        accessSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
      },
      {
        params: { status: 'Hello Ladies + Gentlemen, a signed OAuth request!' },
        nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
        timestamp: '1318622958',
      },
    );
    expect(header).toContain('oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"');
    expect(header.startsWith('OAuth ')).toBe(true);
  });

  it('percent-encodes the RFC 3986 reserved characters', () => {
    expect(oauthEncode("a b!*'()")).toBe('a%20b%21%2A%27%28%29');
  });
});

describe('X bot config and text', () => {
  it('is off until every secret is set', () => {
    expect(xConfig({})).toBeNull();
    expect(xConfig({ ...ENV, X_BOT_POLL_SECRET: '' })).toBeNull();
    expect(xConfig(ENV)).toMatchObject({ mode: 'captions', dailyMax: 200, perPoll: 10, tagGrok: false });
    expect(xConfig({ ...ENV, X_BOT_MODE: 'auto', X_BOT_TAG_GROK: '1' })).toMatchObject({ mode: 'auto', tagGrok: true });
  });

  it('keeps replies within 280 characters (links count as 23)', () => {
    const link = `https://vid2context.com/read?url=${encodeURIComponent('https://www.youtube.com/watch?v=abc')}`;
    const text = replyText({ title: 'x'.repeat(400), durationSec: 4000, link, tagGrok: true });
    expect(text.replace(link, 'x'.repeat(23)).length).toBeLessThanOrEqual(280);
    expect(text).toContain('@grok');
    expect(replyText({ link, tagGrok: false, error: 'no captions' })).toBe("I couldn't read that video: no captions");
  });

  it("finds videos in the mention, the post it replies to, and that post's own video", () => {
    const mentions: XMentions = {
      data: [
        {
          id: '20',
          text: '@v2cbot what is this',
          referenced_tweets: [{ type: 'replied_to', id: '10' }],
        },
      ],
      includes: {
        tweets: [
          {
            id: '10',
            text: 'watch this https://t.co/abc',
            entities: { urls: [{ url: 'https://t.co/abc', expanded_url: 'https://youtu.be/jNQXAC9IVRw' }] },
            attachments: { media_keys: ['m1'] },
          },
        ],
        media: [{ media_key: 'm1', type: 'video' }],
      },
    };
    expect(videoCandidates(mentions.data?.[0] as never, mentions.includes)).toEqual([
      'https://youtu.be/jNQXAC9IVRw',
      'https://x.com/i/status/10',
    ]);
  });
});

function xRoutes(mentions: XMentions, posts: unknown[]) {
  return [
    {
      method: 'GET' as const,
      url: /api\.x\.com\/2\/users\/999\/mentions/,
      response: () => ({ body: JSON.stringify(mentions), headers: { 'content-type': 'application/json' } }),
    },
    {
      method: 'POST' as const,
      url: 'https://api.x.com/2/tweets',
      response: (call: { body?: unknown }) => {
        posts.push(JSON.parse(String(call.body)));
        return { body: JSON.stringify({ data: { id: '30', text: 'ok' } }), headers: { 'content-type': 'application/json' } };
      },
    },
  ];
}

describe('pollX', () => {
  const mentions: XMentions = {
    data: [
      {
        id: '21',
        text: '@v2cbot https://www.youtube.com/watch?v=jNQXAC9IVRw',
        author_id: '1',
        entities: { urls: [{ expanded_url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' }] },
      },
      { id: '22', text: '@v2cbot hi', author_id: '2' },
      { id: '23', text: '@v2cbot my own post', author_id: '999' },
    ],
    meta: { newest_id: '23' },
  };

  it('starts from now on the first run, then replies with a readable link and moves the cursor', async () => {
    const posts: unknown[] = [];
    const fetch = replayFetch([...youtubeRoutes(), ...xRoutes(mentions, posts)]);
    const ctx = createContext({ runtime: 'node', env: ENV, fetch });
    const cfg = xConfig(ENV);
    if (!cfg) throw new Error('config');
    const kv = new MemoryKv();
    const deps = { registry: testRegistry(), kv, origin: 'https://vid2context.com' };

    const first = await pollX(ctx, cfg, deps);
    expect(first).toMatchObject({ replied: 0, skipped: 3, sinceId: '23' });
    expect(posts).toHaveLength(0);

    await kv.kvSet('bots:x:since', '20');
    const second = await pollX(ctx, cfg, deps);
    expect(second).toMatchObject({ checked: 3, replied: 2, skipped: 1, errors: [], sinceId: '23' });
    const [video, howTo] = posts as { text: string; reply: { in_reply_to_tweet_id: string } }[];
    expect(video?.reply.in_reply_to_tweet_id).toBe('21');
    expect(video?.text).toContain('"Me at the zoo"');
    expect(video?.text).toContain('https://vid2context.com/read?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DjNQXAC9IVRw');
    expect(howTo).toEqual({ text: NO_VIDEO_TEXT, reply: { in_reply_to_tweet_id: '22' } });
    expect(await kv.kvGet('bots:x:since')).toBe('23');
    const signed = fetch.calls.filter((c) => /api\.x\.com/.test(c.url));
    expect(signed.every((c) => String((c.headers as Record<string, string>)?.authorization ?? '').startsWith('OAuth '))).toBe(
      true,
    );
  });

  it('stops at the daily cap and keeps the cursor for after the reset', async () => {
    const posts: unknown[] = [];
    const fetch = replayFetch([...youtubeRoutes(), ...xRoutes(mentions, posts)]);
    const ctx = createContext({ runtime: 'node', env: { ...ENV, X_BOT_DAILY_MAX: '1' }, fetch });
    const cfg = xConfig({ ...ENV, X_BOT_DAILY_MAX: '1' });
    if (!cfg) throw new Error('config');
    const kv = new MemoryKv();
    await kv.kvSet('bots:x:since', '20');
    const r = await pollX(ctx, cfg, { registry: testRegistry(), kv, origin: 'https://vid2context.com' });
    expect(r.replied).toBe(1);
    expect(posts).toHaveLength(1);
    expect(await kv.kvGet('bots:x:since')).toBe('21');
  });
});

describe('POST /bots/x/poll', () => {
  it('is 404 without the secrets, 401 with a wrong poll secret, and polls with the right one', async () => {
    const posts: unknown[] = [];
    const fetch = replayFetch([...youtubeRoutes(), ...xRoutes({ data: [], meta: {} }, posts)]);
    const make = (env: Record<string, string>) =>
      botsRoutes({ registry: testRegistry(), makeCtx: () => createContext({ runtime: 'node', env, fetch }) });
    expect((await make({}).request('/bots/x/poll', { method: 'POST' })).status).toBe(404);
    const app = make(ENV);
    expect((await app.request('/bots/x/poll', { method: 'POST', headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    const ok = await app.request('/bots/x/poll', { method: 'POST', headers: { authorization: 'Bearer poll-secret' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ checked: 0, replied: 0 });
  });
});
