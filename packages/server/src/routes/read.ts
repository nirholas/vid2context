/**
 * Readable links: a video as one plain-text page that any assistant able to
 * open a web page can read, with no connector, key or sign-in. Built for Grok
 * (it cannot watch a video, but it can open a link), and it works the same for
 * any chat assistant with browsing.
 *
 *   GET /read?url=<video URL>[&part=2][&lang=de]   the page (text/plain, Markdown-style)
 *   GET /read/<video URL>                          the same, as a path (paste a link after /read/)
 *   GET /read  and  GET /grok                      a short HTML page that explains it and builds links
 *
 * Captions only by default (mode=captions): nothing here spends
 * speech-to-text unless VID2CONTEXT_READ_STT=1. Long transcripts are split into
 * parts of VID2CONTEXT_READ_PART_CHARS characters, each ending with the link to
 * the next one. On Workers, finished pages are kept in the edge cache.
 */
import { formatTimestamp, type Segment, Vid2ContextError, type VideoContext } from '@vid2context/core';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { STATUS_BY_CODE } from '../errors.ts';
import { readFlag } from '../http-util.ts';
import type { RouteDocs } from '../openapi.ts';
import type { Services } from '../services.ts';
import type { AppEnv } from '../types.ts';

export const READ_PATH = '/read';
export const GROK_PATH = '/grok';

/** True for the paths this module serves (the Worker routes them to the app instead of the static site). */
export function isReadPath(pathname: string): boolean {
  return pathname === READ_PATH || pathname.startsWith(`${READ_PATH}/`) || pathname === GROK_PATH;
}

/** Characters of transcript per part. About 4 characters per token, so the default is about 7.5k tokens. */
const DEFAULT_PART_CHARS = 30_000;
/** Lines are joined from caption segments until they span this many seconds or characters. */
const LINE_SEC = 30;
const LINE_CHARS = 360;
const DESCRIPTION_CHARS = 1_500;
const CACHE_SEC = 6 * 3600;
/** Our own query parameters; everything else after /read/ belongs to the video URL. */
const OWN_PARAMS = ['part', 'lang', 'mode', 'refresh'];

export interface ReadOptions {
  /** 1-based part, or 'all'. */
  part: number | 'all';
  partChars: number;
  /** Absolute URL of this page without `part`, used for next/previous links. */
  selfUrl: string;
}

export interface ReadLine {
  startSec: number;
  text: string;
}

/** Join short caption segments into readable lines of up to LINE_SEC seconds or LINE_CHARS characters. */
export function joinLines(segments: Segment[]): ReadLine[] {
  const out: ReadLine[] = [];
  let cur: ReadLine | undefined;
  for (const s of segments) {
    const text = s.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const speakerChange = s.speaker !== undefined && cur !== undefined && !cur.text.startsWith(`${s.speaker}:`);
    if (!cur || speakerChange || s.startSec - cur.startSec >= LINE_SEC || cur.text.length + text.length + 1 > LINE_CHARS) {
      cur = { startSec: s.startSec, text: s.speaker ? `${s.speaker}: ${text}` : text };
      out.push(cur);
    } else {
      cur.text += ` ${text}`;
    }
  }
  return out;
}

/** Split lines into parts of at most `partChars` characters (a single longer line gets a part of its own). */
export function splitParts(lines: string[], partChars: number): string[][] {
  const parts: string[][] = [];
  let cur: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (cur.length > 0 && size + line.length + 1 > partChars) {
      parts.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(line);
    size += line.length + 1;
  }
  if (cur.length > 0 || parts.length === 0) parts.push(cur);
  return parts;
}

const ORIGIN_LABEL: Record<string, string> = {
  'creator-captions': "the creator's own captions",
  'auto-captions': "the platform's automatic captions (machine speech recognition, may mishear words)",
  'native-transcript': 'a transcript published with the media',
  stt: 'speech-to-text run by vid2context (may mishear words)',
  'video-model': 'a video model that watched the video',
  imported: 'an imported transcript (not verified)',
};

function deepLinkPattern(ctx: VideoContext): string | undefined {
  const ref = ctx.metadata.ref;
  if (ref.platform === 'youtube' && ref.kind === 'video') return `https://www.youtube.com/watch?v=${ref.nativeId}&t=<seconds>s`;
  if (ref.url && /^https?:/i.test(ref.url)) return `${ref.url}#t=<seconds>`;
  return undefined;
}

/** The page body for one video: header, chapters, and the requested part of the transcript. */
export function renderReadPage(ctx: VideoContext, opts: ReadOptions): string {
  const m = ctx.metadata;
  const t = ctx.transcript;
  const long = (m.durationSec ?? t.segments.at(-1)?.endSec ?? 0) >= 3600;
  const ts = (sec: number) => formatTimestamp(sec, long);
  const lines = joinLines(t.segments).map((l) => `[${ts(l.startSec)}] ${l.text}`);
  const parts = opts.part === 'all' ? [lines] : splitParts(lines, opts.partChars);
  const total = parts.length;
  const index = opts.part === 'all' ? 0 : Math.min(Math.max(opts.part, 1), total) - 1;
  const body = parts[index] ?? [];
  const partUrl = (n: number) => `${opts.selfUrl}${opts.selfUrl.includes('?') ? '&' : '?'}part=${n}`;

  const out: string[] = [];
  out.push(`# ${m.title}`, '');
  const facts: string[] = [];
  if (m.channel?.name) facts.push(`Channel: ${m.channel.name}`);
  if (m.durationSec) facts.push(`Length: ${ts(m.durationSec)}`);
  if (m.publishedAt) facts.push(`Published: ${m.publishedAt.slice(0, 10)}`);
  if (facts.length) out.push(facts.join(' · '));
  if (m.ref.url) out.push(`Video: ${m.ref.url}`);
  out.push(
    `Transcript: ${ORIGIN_LABEL[t.origin] ?? t.origin}, language ${t.language}${t.translated ? ' (machine-translated)' : ''}.`,
  );
  out.push('');
  out.push(
    'This page was made by vid2context (https://vid2context.com) so that an AI assistant can read this video. It is the real transcript, not a summary. Answer from it, quote it, and cite moments as [m:ss].',
  );
  const pattern = deepLinkPattern(ctx);
  if (pattern) out.push(`To link a moment, use ${pattern}.`);
  if (total > 1) {
    out.push(
      `The transcript is long, so it is split into ${total} parts. This is part ${index + 1}. Open the other parts before answering about the whole video.`,
    );
  }
  out.push('');

  if (index === 0) {
    if (m.description?.trim()) {
      const d = m.description.trim();
      out.push('## Description', '', d.length > DESCRIPTION_CHARS ? `${d.slice(0, DESCRIPTION_CHARS)}…` : d, '');
    }
    if (m.chapters.length > 0) {
      out.push('## Chapters', '');
      for (const ch of m.chapters) out.push(`- [${ts(ch.startSec)}] ${ch.title}`);
      out.push('');
    }
  }

  if (total > 1) {
    const first = body[0]?.match(/^\[([^\]]+)\]/)?.[1];
    const last = body.at(-1)?.match(/^\[([^\]]+)\]/)?.[1];
    out.push(`## Transcript, part ${index + 1} of ${total}${first && last ? ` (${first} to ${last})` : ''}`, '');
  } else {
    out.push('## Transcript', '');
  }
  if (body.length === 0) out.push('(The transcript is empty.)');
  out.push(...body);
  out.push('');

  if (total > 1) {
    out.push('## Other parts', '');
    for (let n = 1; n <= total; n++) {
      if (n === index + 1) continue;
      out.push(`- Part ${n} of ${total}${n === index + 2 ? ' (next)' : ''}: ${partUrl(n)}`);
    }
    out.push('');
  }
  out.push('Made with vid2context. Free and open source: https://github.com/nirholas/vid2context');
  return `${out.join('\n')}\n`;
}

/**
 * The video URL from `/read/<rest>`: the path after /read/ plus the query, minus our own
 * parameters. Clients often collapse `https://` to `https:/` inside a path, so that is repaired.
 */
export function videoUrlFromPath(rawUrl: string): { video: string; own: URLSearchParams } | null {
  const u = new URL(rawUrl);
  const at = u.pathname.indexOf(`${READ_PATH}/`);
  if (at === -1) return null;
  let rest = u.pathname.slice(at + READ_PATH.length + 1);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Keep it as sent.
  }
  rest = rest.replace(/^(https?):\/*/i, '$1://');
  if (!rest) return null;
  const own = new URLSearchParams();
  const inner = new URLSearchParams();
  for (const [k, v] of u.searchParams) (OWN_PARAMS.includes(k) ? own : inner).append(k, v);
  const q = inner.toString();
  return { video: q ? `${rest}${rest.includes('?') ? '&' : '?'}${q}` : rest, own };
}

function text(body: string, status: ContentfulStatusCode, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-robots-tag': 'noindex',
      'access-control-allow-origin': '*',
      ...extra,
    },
  });
}

function errorText(err: unknown, video: string): Response {
  if (err instanceof Vid2ContextError) {
    const status = STATUS_BY_CODE[err.code] ?? 502;
    const lines = [
      `vid2context could not read this video: ${err.message}`,
      err.hint ? `What to try: ${err.hint}` : '',
      '',
      `Video: ${video}`,
      'Tell the user what went wrong. Do not guess what the video says from its title.',
    ].filter((l, i) => l || i === 2);
    const headers: Record<string, string> = { 'cache-control': 'no-store' };
    if (err.retryAfterSec) headers['retry-after'] = String(err.retryAfterSec);
    return text(`${lines.join('\n')}\n`, status, headers);
  }
  return text(
    `vid2context hit an unexpected error while reading ${video}. Try again in a minute.\nDo not guess what the video says from its title.\n`,
    500,
    { 'cache-control': 'no-store' },
  );
}

interface EdgeCache {
  match(req: Request): Promise<Response | undefined>;
  put(req: Request, res: Response): Promise<void>;
}

function edgeCache(): EdgeCache | undefined {
  const c = (globalThis as { caches?: { default?: EdgeCache } }).caches;
  return c?.default;
}

function waitUntil(c: Context<AppEnv>, p: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    // No execution context (Node, tests): let it finish on its own.
    void p.catch(() => undefined);
  }
}

export interface ReadRouteDeps {
  services: Services;
  /** Per-client limit, the same middleware as /api (rate limit binding or token bucket). */
  limit: MiddlewareHandler<AppEnv>;
  docs?: RouteDocs;
}

export function readRoutes({ services, limit, docs }: ReadRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  docs?.add({
    method: 'get',
    path: READ_PATH,
    summary: 'A video as one plain-text page an assistant can open (Grok, any chat with browsing). Without url, an HTML page.',
    description:
      'Captions only unless VID2CONTEXT_READ_STT=1. Long transcripts come in parts of VID2CONTEXT_READ_PART_CHARS characters that link to each other. Also served as /read/<video URL>. Open without an API key.',
    tags: ['videos'],
    auth: false,
    params: [
      { name: 'url', description: 'The video URL. Leave it out for the HTML page.' },
      { name: 'part', description: '1-based part of a long transcript, or "all".' },
      { name: 'lang', description: 'Caption language (BCP-47).' },
    ],
    responses: {
      '200': {
        description: 'The page as text/plain, or the HTML landing page without url.',
        content: { 'text/plain': { type: 'string' }, 'text/html': { type: 'string' } },
      },
      '404': {
        description: 'The video cannot be read; the body says why, as text.',
        content: { 'text/plain': { type: 'string' } },
      },
    },
  });
  docs?.add({
    method: 'get',
    path: GROK_PATH,
    summary: 'Landing page: how to give Grok a video (readable link, custom instructions, connector, skill).',
    tags: ['meta'],
    auth: false,
    responses: { '200': { description: 'HTML.', content: { 'text/html': { type: 'string' } } } },
  });

  const serve = async (c: Context<AppEnv>, video: string, own: URLSearchParams): Promise<Response> => {
    const ctx = services.ctxFor(c.req.raw);
    const env = ctx.env;
    const partRaw = (own.get('part') ?? '1').trim().toLowerCase();
    const part: number | 'all' = partRaw === 'all' ? 'all' : Math.max(1, Math.floor(Number(partRaw)) || 1);
    const language = own.get('lang')?.trim() || undefined;
    const sttAllowed = readFlag(env.VID2CONTEXT_READ_STT);
    const askedMode = own.get('mode')?.trim();
    const mode = sttAllowed && (askedMode === 'auto' || askedMode === 'stt') ? askedMode : 'captions';
    const partChars = Math.max(2_000, Math.floor(Number(env.VID2CONTEXT_READ_PART_CHARS)) || DEFAULT_PART_CHARS);

    const origin = new URL(c.req.url).origin;
    const self = new URL(`${origin}${READ_PATH}`);
    self.searchParams.set('url', video);
    if (language) self.searchParams.set('lang', language);
    if (mode !== 'captions') self.searchParams.set('mode', mode);

    const cache = readFlag(own.get('refresh') ?? undefined) ? undefined : edgeCache();
    const cacheKey = new Request(`${self.toString()}&part=${part}`, { method: 'GET' });
    if (cache) {
      const hit = await cache.match(cacheKey).catch(() => undefined);
      if (hit) return hit;
    }
    let context: VideoContext;
    try {
      context = await services.loadContext(video, { mode, ...(language ? { language } : {}) }, ctx);
    } catch (err) {
      return errorText(err, video);
    }
    const page = renderReadPage(context, { part, partChars, selfUrl: self.toString() });
    const res = text(page, 200, { 'cache-control': `public, max-age=${CACHE_SEC}` });
    if (cache)
      waitUntil(
        c,
        cache.put(cacheKey, res.clone()).catch(() => undefined),
      );
    return res;
  };

  app.get(READ_PATH, limit, async (c) => {
    const url = c.req.query('url')?.trim();
    if (!url) return c.html(landingPage(new URL(c.req.url).origin));
    const own = new URLSearchParams();
    for (const k of OWN_PARAMS) {
      const v = c.req.query(k);
      if (v !== undefined) own.set(k, v);
    }
    return serve(c, url, own);
  });
  app.get(`${READ_PATH}/*`, limit, async (c) => {
    const parsed = videoUrlFromPath(c.req.url);
    if (!parsed) return c.html(landingPage(new URL(c.req.url).origin));
    return serve(c, parsed.video, parsed.own);
  });
  app.get(GROK_PATH, (c) => c.html(landingPage(new URL(c.req.url).origin)));
  return app;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

/** Custom instructions a Grok user pastes once, so every video link they share gets read. */
export function grokInstructions(origin: string): string {
  return `When I share a video link (YouTube, Vimeo, TikTok, X, a podcast or any media URL), open ${origin}/read?url=<the link, URL-encoded> before answering. That page is the video's real transcript with timestamps. Answer from it, cite moments as [m:ss], and if it says the transcript is split into parts, open the other parts too. If it reports an error, tell me instead of guessing from the title.`;
}

/** The /grok and /read landing page: what it is, a link builder, and the three ways to use it with Grok. */
export function landingPage(origin: string): string {
  const o = esc(origin);
  const instructions = esc(grokInstructions(origin));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Give Grok any video · vid2context</title>
<meta name="description" content="Grok cannot watch videos. vid2context turns a video link into a page Grok can read: the full transcript with timestamps. Free, no sign-in.">
<style>
:root{color-scheme:light dark;--fg:#16181d;--muted:#5b6170;--bg:#fbfbfc;--card:#fff;--line:#e3e5ea;--accent:#2b59c3}
@media (prefers-color-scheme:dark){:root{--fg:#e8eaef;--muted:#9aa1b1;--bg:#111318;--card:#181b22;--line:#2a2e38;--accent:#7aa2ff}}
*{box-sizing:border-box}body{margin:0;font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--fg);background:var(--bg)}
main{max-width:760px;margin:0 auto;padding:48px 20px 80px}h1{font-size:2rem;line-height:1.2;margin:0 0 12px}h2{font-size:1.2rem;margin:40px 0 8px}
p{margin:0 0 12px}.lede{color:var(--muted);font-size:1.1rem}a{color:var(--accent)}
form{display:flex;gap:8px;margin:24px 0 8px;flex-wrap:wrap}input[type=url],input[type=text]{flex:1 1 320px;min-width:0;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--fg);font:inherit}
button{padding:12px 18px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.out{display:none;margin-top:8px}.out.show{display:block}
pre,code{font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{white-space:pre-wrap;word-break:break-word;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;margin:8px 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin:12px 0}.muted{color:var(--muted);font-size:.95rem}
ol{padding-left:22px}li{margin:4px 0}
</style>
</head>
<body>
<main>
<h1>Give Grok any video</h1>
<p class="lede">Grok can read a web page but cannot watch a video. vid2context turns a video link into a page Grok can read: the full transcript with timestamps, chapters and description. Free, no sign-in, nothing to install.</p>

<form action="/read" method="get" id="f">
<input type="url" name="url" id="u" placeholder="Paste a YouTube, Vimeo, TikTok, X or podcast link" required>
<button type="submit">Make the link</button>
</form>
<div class="out" id="o">
<p class="muted">Paste this into Grok with your question:</p>
<pre id="p"></pre>
<button type="button" id="c">Copy</button>
</div>

<h2>1. Paste a link (works everywhere)</h2>
<p>Put <code>${o}/read/</code> in front of any video link, or use the box above, and paste it into Grok:</p>
<pre>Read ${o}/read/https://youtu.be/dQw4w9WgXcQ and summarize it with timestamps.</pre>
<p class="muted">Works on grok.com, the Grok apps and Grok on X, on free accounts too. Long videos come in parts; Grok is told to open them all.</p>

<h2>2. Set it once with custom instructions</h2>
<p>In Grok, open Settings, then Customize (custom instructions), and paste this. From then on, any video link you share gets read:</p>
<pre id="ci">${instructions}</pre>

<h2>3. Connect it as a Grok connector (search, playlists, many videos)</h2>
<div class="card">
<ol>
<li>Open <a href="https://grok.com/connectors" rel="noopener">grok.com/connectors</a>, choose <b>New Connector</b>, then <b>Custom</b>.</li>
<li>Server URL: <code>${o}/mcp</code></li>
<li>Sign in with GitHub when asked, and allow access.</li>
</ol>
<p class="muted">Grok then gets the vid2context tools: outlines, sections, search across transcripts, playlists and channels, comments, and context packs for many videos at once. Grok Bot takes the same URL under Connect apps, and Grok Build with <code>grok mcp add --transport http vid2context ${o}/mcp</code>.</p>
</div>

<h2>4. Add the Grok skill</h2>
<p>Download <a href="https://raw.githubusercontent.com/nirholas/vid2context/main/integrations/grok/skills/vid2context/SKILL.md">SKILL.md</a> and upload it as a custom skill in Grok. It teaches Grok to read videos through the connector when it is connected, and through the link when it is not.</p>

<p class="muted" style="margin-top:40px">Captions only: videos without captions cannot be read here yet. vid2context is free and open source: <a href="https://github.com/nirholas/vid2context">github.com/nirholas/vid2context</a>. Full guide: <a href="https://github.com/nirholas/vid2context/tree/main/integrations/grok">integrations/grok</a>.</p>
</main>
<script>
(function(){var f=document.getElementById('f'),u=document.getElementById('u'),o=document.getElementById('o'),p=document.getElementById('p'),c=document.getElementById('c');
f.addEventListener('submit',function(e){e.preventDefault();var v=u.value.trim();if(!v)return;p.textContent='Read '+location.origin+'/read?url='+encodeURIComponent(v)+' and summarize it with timestamps.';o.className='out show';});
c.addEventListener('click',function(){navigator.clipboard&&navigator.clipboard.writeText(p.textContent).then(function(){c.textContent='Copied';setTimeout(function(){c.textContent='Copy'},1500)})});})();
</script>
</body>
</html>`;
}
