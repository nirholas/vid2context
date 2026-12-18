/**
 * The X (Twitter) reply bot. Someone mentions the bot under a post with a video
 * (or a video link); the bot replies with a vid2context readable link
 * (`/read?url=...`), which Grok and any assistant that browses can open. On X,
 * where people already ask Grok about posts, that turns "Grok, what does this
 * video say?" from a guess into an answer.
 *
 * X has no free push for mentions, so the bot polls: POST /bots/x/poll (with
 * the poll secret), called by the Worker's cron trigger or any scheduler. Each
 * run reads new mentions since the last one (the cursor lives in KV), finds a
 * video, checks that vid2context can read it, and replies. Requests are signed
 * with OAuth 1.0a user context for the bot's account.
 */
import {
  type Ctx,
  formatTimestamp,
  getVideoContext,
  type KvStore,
  type Registry,
  type TranscriptMode,
  Vid2ContextError,
} from '@vid2context/core';
import { extractUrls, pickVideo } from './input.ts';

export const X_API = 'https://api.x.com/2';

export interface XConfig {
  consumerKey: string;
  consumerSecret: string;
  accessToken: string;
  accessSecret: string;
  /** The bot account's numeric user id. */
  userId: string;
  /** Bearer secret that POST /bots/x/poll requires. */
  pollSecret: string;
  /** Public origin for the readable links, e.g. https://vid2context.com. */
  origin?: string;
  /** captions (default), or auto to allow speech-to-text for videos without captions (X's own videos). */
  mode: TranscriptMode;
  /** Most replies per UTC day. */
  dailyMax: number;
  /** Most mentions handled per poll. */
  perPoll: number;
  /** Add "@grok" to replies so Grok answers in the thread from the link. */
  tagGrok: boolean;
}

const val = (env: Record<string, string | undefined>, name: string): string | undefined => env[name]?.trim() || undefined;

function int(v: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!v || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** The bot's settings, or null when any required secret is missing (the route then answers 404). */
export function xConfig(env: Record<string, string | undefined>): XConfig | null {
  const consumerKey = val(env, 'X_BOT_CONSUMER_KEY');
  const consumerSecret = val(env, 'X_BOT_CONSUMER_SECRET');
  const accessToken = val(env, 'X_BOT_ACCESS_TOKEN');
  const accessSecret = val(env, 'X_BOT_ACCESS_SECRET');
  const userId = val(env, 'X_BOT_USER_ID');
  const pollSecret = val(env, 'X_BOT_POLL_SECRET');
  if (!consumerKey || !consumerSecret || !accessToken || !accessSecret || !userId || !pollSecret) return null;
  let origin: string | undefined;
  try {
    origin = val(env, 'X_BOT_READ_ORIGIN') ? new URL(val(env, 'X_BOT_READ_ORIGIN') as string).origin : undefined;
  } catch {
    origin = undefined;
  }
  const mode = val(env, 'X_BOT_MODE') === 'auto' ? 'auto' : 'captions';
  return {
    consumerKey,
    consumerSecret,
    accessToken,
    accessSecret,
    userId,
    pollSecret,
    ...(origin ? { origin } : {}),
    mode,
    dailyMax: int(val(env, 'X_BOT_DAILY_MAX'), 200, 0, 100_000),
    perPoll: int(val(env, 'X_BOT_PER_POLL'), 10, 1, 100),
    tagGrok: ['1', 'true', 'yes'].includes((val(env, 'X_BOT_TAG_GROK') ?? '').toLowerCase()),
  };
}

// ---------------------------------------------------------------- OAuth 1.0a (RFC 5849, HMAC-SHA1)

/** RFC 3986 percent-encoding, as OAuth 1.0a requires (encodeURIComponent leaves !'()* alone). */
export function oauthEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export interface OAuth1Credentials {
  consumerKey: string;
  consumerSecret: string;
  accessToken: string;
  accessSecret: string;
}

/**
 * The Authorization header for one request. `params` are form-encoded body
 * parameters (none for JSON bodies); query parameters are read from the URL.
 */
export async function oauth1Header(
  method: string,
  url: string,
  creds: OAuth1Credentials,
  opts: { params?: Record<string, string>; nonce?: string; timestamp?: string } = {},
): Promise<string> {
  const u = new URL(url);
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: opts.nonce ?? crypto.randomUUID().replace(/-/g, ''),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: opts.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: '1.0',
  };
  const all: [string, string][] = [...Object.entries(oauth), ...Object.entries(opts.params ?? {}), ...u.searchParams.entries()];
  const paramString = all
    .map(([k, v]) => [oauthEncode(k), oauthEncode(v)] as const)
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const base = `${method.toUpperCase()}&${oauthEncode(baseUrl)}&${oauthEncode(paramString)}`;
  const key = `${oauthEncode(creds.consumerSecret)}&${oauthEncode(creds.accessSecret)}`;
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(base)));
  const signature = btoa(String.fromCharCode(...sig));
  const header = { ...oauth, oauth_signature: signature };
  return `OAuth ${Object.entries(header)
    .map(([k2, v]) => `${oauthEncode(k2)}="${oauthEncode(v)}"`)
    .join(', ')}`;
}

// ---------------------------------------------------------------- X API v2

export interface XTweet {
  id: string;
  text: string;
  author_id?: string;
  entities?: { urls?: { url?: string; expanded_url?: string; unwound_url?: string }[] };
  referenced_tweets?: { type: 'replied_to' | 'quoted' | 'retweeted'; id: string }[];
  attachments?: { media_keys?: string[] };
}

export interface XMentions {
  data?: XTweet[];
  includes?: { tweets?: XTweet[]; media?: { media_key: string; type: string }[] };
  meta?: { newest_id?: string; result_count?: number };
}

async function xFetch(ctx: Ctx, cfg: XConfig, method: 'GET' | 'POST', url: string, body?: unknown): Promise<unknown> {
  const res = await ctx.fetch(url, {
    method,
    headers: {
      authorization: await oauth1Header(method, url, cfg),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Vid2ContextError(
      res.status === 429 ? 'rate-limited' : 'upstream',
      `X API ${method} ${new URL(url).pathname}: HTTP ${res.status}`,
      {
        hint: text.slice(0, 300),
        ...(res.status === 429 ? { retryAfterSec: 900 } : {}),
      },
    );
  }
  return text ? JSON.parse(text) : {};
}

export function mentionsUrl(cfg: XConfig, sinceId: string | undefined): string {
  const u = new URL(`${X_API}/users/${encodeURIComponent(cfg.userId)}/mentions`);
  u.searchParams.set('max_results', String(Math.max(5, Math.min(100, cfg.perPoll))));
  u.searchParams.set('tweet.fields', 'author_id,entities,referenced_tweets,attachments');
  u.searchParams.set('expansions', 'referenced_tweets.id,referenced_tweets.id.attachments.media_keys,attachments.media_keys');
  u.searchParams.set('media.fields', 'type');
  if (sinceId) u.searchParams.set('since_id', sinceId);
  return u.toString();
}

/**
 * Video candidates for one mention, best first: links in the mention, links in
 * the post it replies to or quotes, then that post itself when it carries a video.
 */
export function videoCandidates(mention: XTweet, includes: XMentions['includes']): string[] {
  const linksOf = (t: XTweet): string[] => {
    const fromEntities = (t.entities?.urls ?? []).map((u) => u.unwound_url ?? u.expanded_url ?? u.url ?? '').filter(Boolean);
    return [...fromEntities, ...extractUrls(t.text)].filter((u) => !/^https?:\/\/t\.co\//i.test(u));
  };
  const media = new Map((includes?.media ?? []).map((m) => [m.media_key, m.type]));
  const hasVideo = (t: XTweet) =>
    (t.attachments?.media_keys ?? []).some((k) => media.get(k) === 'video' || media.get(k) === 'animated_gif');
  const out: string[] = [];
  const own = linksOf(mention).filter((u) => !isPostOf(u, mention.id));
  out.push(...own);
  if (hasVideo(mention)) out.push(`https://x.com/i/status/${mention.id}`);
  for (const ref of mention.referenced_tweets ?? []) {
    if (ref.type === 'retweeted') continue;
    const t = includes?.tweets?.find((x) => x.id === ref.id);
    if (!t) continue;
    out.push(...linksOf(t).filter((u) => !isPostOf(u, t.id)));
    if (hasVideo(t)) out.push(`https://x.com/i/status/${t.id}`);
  }
  return [...new Set(out)];
}

function isPostOf(url: string, id: string): boolean {
  // A post's own media link (x.com/<user>/status/<id>/photo/1) is not a separate video.
  return new RegExp(`/status/${id}(/|$|\\?)`).test(url) && /\/photo\//.test(url);
}

/** The reply text. X counts every link as 23 characters, so titles are cut to keep it under 280. */
export function replyText(opts: {
  title?: string;
  durationSec?: number;
  link: string;
  tagGrok: boolean;
  error?: string;
}): string {
  if (opts.error) return `I couldn't read that video: ${opts.error.slice(0, 180)}`;
  const title = (opts.title ?? 'This video').replace(/\s+/g, ' ').trim();
  const cut = title.length > 110 ? `${title.slice(0, 109)}…` : title;
  const len = opts.durationSec ? ` (${formatTimestamp(opts.durationSec)})` : '';
  const lines = [`"${cut}"${len}: the full transcript with timestamps, ready for Grok or any AI:`, opts.link];
  if (opts.tagGrok) lines.push('', '@grok read the link and sum up the video, with timestamps.');
  return lines.join('\n');
}

export const NO_VIDEO_TEXT =
  'Mention me in a reply to a post with a video or a video link (YouTube, X, TikTok, Vimeo, podcasts), and I will reply with its transcript, ready for Grok or any AI.';

// ---------------------------------------------------------------- one poll

export interface PollDeps {
  registry: Registry;
  kv: KvStore;
  /** Origin for readable links when X_BOT_READ_ORIGIN is not set (the request's origin). */
  origin: string;
  now?: () => number;
}

export interface PollResult {
  checked: number;
  replied: number;
  skipped: number;
  errors: string[];
  sinceId?: string;
}

const CURSOR_KEY = 'bots:x:since';
const dayKey = (now: number) => `bots:x:replies:${new Date(now).toISOString().slice(0, 10)}`;

/** Read new mentions and reply to each. Safe to run concurrently with itself only by accident: the cursor makes reruns cheap. */
export async function pollX(ctx: Ctx, cfg: XConfig, deps: PollDeps): Promise<PollResult> {
  const now = deps.now ?? Date.now;
  const result: PollResult = { checked: 0, replied: 0, skipped: 0, errors: [] };
  const since = (await deps.kv.kvGet<string>(CURSOR_KEY)) ?? undefined;
  const page = (await xFetch(ctx, cfg, 'GET', mentionsUrl(cfg, since))) as XMentions;
  const mentions = [...(page.data ?? [])].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  // First run: start from now instead of answering old mentions.
  if (!since) {
    const newest = page.meta?.newest_id ?? mentions.at(-1)?.id;
    if (newest) await deps.kv.kvSet(CURSOR_KEY, newest);
    return { ...result, skipped: mentions.length, ...(newest ? { sinceId: newest } : {}) };
  }
  const origin = cfg.origin ?? deps.origin;
  for (const m of mentions.slice(0, cfg.perPoll)) {
    const sent = (await deps.kv.kvGet<number>(dayKey(now()))) ?? 0;
    // At the daily cap, stop without moving the cursor: these mentions are answered after 00:00 UTC.
    if (m.author_id !== cfg.userId && sent >= cfg.dailyMax) break;
    result.checked++;
    try {
      const text = m.author_id === cfg.userId ? null : await replyFor(ctx, cfg, deps.registry, m, page.includes, origin);
      if (text === null) {
        result.skipped++;
      } else {
        await xFetch(ctx, cfg, 'POST', `${X_API}/tweets`, { text, reply: { in_reply_to_tweet_id: m.id } });
        await deps.kv.kvSet(dayKey(now()), sent + 1, { ttlSec: 2 * 86_400 });
        result.replied++;
      }
    } catch (err) {
      result.errors.push(`${m.id}: ${(err as Error).message}`);
      // Rate limited by X: keep the cursor, so this mention is retried on the next run.
      if (err instanceof Vid2ContextError && err.code === 'rate-limited') break;
    }
    await deps.kv.kvSet(CURSOR_KEY, m.id);
    result.sinceId = m.id;
  }
  return result;
}

/** The reply for one mention, or null to stay quiet (a bare mention in an unrelated thread gets the how-to once). */
async function replyFor(
  ctx: Ctx,
  cfg: XConfig,
  registry: Registry,
  m: XTweet,
  includes: XMentions['includes'],
  origin: string,
): Promise<string | null> {
  const candidates = videoCandidates(m, includes);
  if (candidates.length === 0) return NO_VIDEO_TEXT;
  let picked: { input: string };
  try {
    picked = pickVideo(registry, candidates);
  } catch {
    return NO_VIDEO_TEXT;
  }
  const link = new URL(`${origin}/read`);
  link.searchParams.set('url', picked.input);
  if (cfg.mode !== 'captions') link.searchParams.set('mode', cfg.mode);
  try {
    const context = await getVideoContext(registry, picked.input, { mode: cfg.mode }, ctx);
    return replyText({
      title: context.metadata.title,
      ...(context.metadata.durationSec ? { durationSec: context.metadata.durationSec } : {}),
      link: link.toString(),
      tagGrok: cfg.tagGrok,
    });
  } catch (err) {
    const msg =
      err instanceof Vid2ContextError && err.code === 'no-transcript'
        ? 'it has no captions, and this bot reads captions only.'
        : err instanceof Vid2ContextError
          ? err.message
          : 'something went wrong. Try again later.';
    return replyText({ link: link.toString(), tagGrok: false, error: msg });
  }
}
