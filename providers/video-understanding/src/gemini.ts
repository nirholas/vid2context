/**
 * Gemini through its native generateContent API (AI Studio key, free tier).
 *
 * A public YouTube video is passed as a link: nothing is downloaded, so this
 * works on every runtime. Any other video is sent as clips, inline, which
 * needs a machine that can open it (`openMedia`).
 *
 * Long videos are watched in windows (videoMetadata.startOffset/endOffset), so
 * one request stays inside the context, the output limit and the free tier's
 * tokens per minute. Field names follow the v1beta discovery document
 * (read 2026-12-16): https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta
 */
import {
  type Ctx,
  type Env,
  fetchWithTimeout,
  keyPool,
  pooledService,
  type UnderstandOptions,
  Vid2ContextError,
  type VideoRef,
  type VideoRung,
} from '@vid2context/core';
import { toBase64 } from './base64.ts';
import { readAnswer, type Window } from './parse.ts';
import { watchPrompt, watchSchema } from './prompt.ts';
import { watchPieces } from './windows.ts';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** Free-tier models that take video and audio (AI Studio pricing page, 2026-12-16), best first. Quota is per model. */
const DEFAULT_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
/** One request: 30 minutes at low resolution is about 180k tokens (100 a second). */
const WINDOW_SEC = 30 * 60;
/** With a transcript the answer is far longer, and answers are capped. */
const WINDOW_WITH_TRANSCRIPT_SEC = 15 * 60;
/** Up to here frames keep the model's default detail (about 300 tokens a second). */
const DETAIL_SEC = 10 * 60;
/** Clips sent inline: well under the 20 MB a request may have. */
const CLIP_SEC = 5 * 60;
const RESOLUTIONS = ['low', 'medium', 'high'];

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function youtubeWatchUrl(ref: VideoRef): string | undefined {
  return ref.platform === 'youtube' && ref.kind === 'video' ? `https://www.youtube.com/watch?v=${ref.nativeId}` : undefined;
}

/** Equal windows over the video. Unknown length: one open window, which the model reads to the end. */
export function windowsFor(durationSec: number | undefined, windowSec: number): Window[] {
  if (!durationSec) return [{ startSec: 0, endSec: Number.POSITIVE_INFINITY }];
  const out: Window[] = [];
  for (let s = 0; s < durationSec; s += windowSec) out.push({ startSec: s, endSec: Math.min(s + windowSec, durationSec) });
  return out;
}

type Media = { fileUri: string } | { mimeType: string; data: string };

export function buildGeminiBody(
  media: Media,
  w: Window,
  opts: Pick<UnderstandOptions, 'language' | 'focus' | 'transcript' | 'durationSec'>,
  env: Env,
): Record<string, unknown> {
  const isLink = 'fileUri' in media;
  const windowed = isLink && opts.durationSec !== undefined && (w.startSec > 0 || w.endSec < opts.durationSec);
  const wanted = env.GEMINI_VIDEO_RESOLUTION?.trim().toLowerCase();
  const resolution =
    wanted && RESOLUTIONS.includes(wanted)
      ? wanted
      : isLink && (opts.durationSec === undefined || opts.durationSec > DETAIL_SEC)
        ? 'low'
        : undefined;
  const length = Number.isFinite(w.endSec) ? w.endSec - w.startSec : undefined;
  return {
    contents: [
      {
        role: 'user',
        parts: [
          {
            ...(isLink ? { fileData: media } : { inlineData: media }),
            ...(windowed
              ? { videoMetadata: { startOffset: `${Math.floor(w.startSec)}s`, endOffset: `${Math.ceil(w.endSec)}s` } }
              : {}),
          },
          { text: watchPrompt({ ...opts, hears: true, durationSec: length }) },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseJsonSchema: watchSchema({ hears: true, transcript: opts.transcript }),
      ...(resolution ? { mediaResolution: `MEDIA_RESOLUTION_${resolution.toUpperCase()}` } : {}),
    },
  };
}

interface GoogleError {
  error?: { message?: string; status?: string; details?: { reason?: string; retryDelay?: string }[] };
}

export function geminiError(status: number, body: string, label: string): Vid2ContextError {
  let parsed: GoogleError = {};
  try {
    parsed = JSON.parse(body) as GoogleError;
  } catch {
    // Not JSON: the raw text below is the best there is.
  }
  const detail = parsed.error?.message ?? body.slice(0, 300);
  const details = parsed.error?.details ?? [];
  const message = `${label}: HTTP ${status}${detail ? `: ${detail}` : ''}`;
  if (status === 429) {
    const delay = details.map((d) => Number.parseFloat(d.retryDelay ?? '')).find((n) => n > 0);
    return new Vid2ContextError('rate-limited', message, {
      status,
      ...(delay ? { retryAfterSec: Math.ceil(delay) } : {}),
      hint: 'The free tier has limits per minute and per day, and 8 hours of YouTube video a day. Wait, or let the next rung run.',
    });
  }
  // A wrong key is a 400 here, with reason API_KEY_INVALID.
  if (status === 401 || status === 403 || details.some((d) => d.reason === 'API_KEY_INVALID')) {
    return new Vid2ContextError('auth', message, {
      status,
      hint: 'Check GEMINI_API_KEY (https://aistudio.google.com/apikey). By link, only public YouTube videos can be watched.',
    });
  }
  if (status === 404) {
    return new Vid2ContextError('not-found', message, { status, hint: 'Set GEMINI_VIDEO_MODEL to a current model id.' });
  }
  return new Vid2ContextError('upstream', message, {
    status,
    hint: 'By link, Gemini can only watch public YouTube videos, not private, unlisted or age-restricted ones.',
  });
}

interface GeminiAnswer {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

export function answerText(json: GeminiAnswer, label: string): string {
  const c = json.candidates?.[0];
  const text = (c?.content?.parts ?? [])
    .filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('');
  const reason = json.promptFeedback?.blockReason ?? c?.finishReason;
  if (!text || (reason && reason !== 'STOP')) {
    throw new Vid2ContextError(
      'upstream',
      `${label}: ${text ? 'the answer is incomplete' : 'no answer'} (${reason ?? 'unknown'}).`,
    );
  }
  return text;
}

async function ask(model: string, key: string, body: Record<string, unknown>, label: string, ctx: Ctx): Promise<string> {
  const res = await fetchWithTimeout(
    ctx,
    `${BASE}/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
    },
    10 * 60_000,
  );
  if (!res.ok) throw geminiError(res.status, await res.text().catch(() => ''), label);
  return answerText((await res.json()) as GeminiAnswer, label);
}

export function geminiRungs(env: Env, provider: string): VideoRung[] {
  const chosen = list(env.GEMINI_VIDEO_MODEL);
  const models = chosen.length > 0 ? chosen : DEFAULT_MODELS;
  const keys = keyPool(env, 'GEMINI_API_KEY');
  const slots = keys.length > 0 ? keys : [{ key: '', envVar: 'GEMINI_API_KEY', index: 0 }];
  return models.flatMap((model, mi) =>
    slots.map((k): VideoRung => {
      const service = pooledService('gemini', k.index);
      const id = `video/${service}/${model}`;
      return {
        id,
        provider,
        service,
        model,
        tier: 'free',
        priority: 10 + mi,
        quality: mi === 0 ? 5 : 4,
        capabilities: ['visual-notes', 'transcript', 'audio'],
        requires: [k.envVar],
        isEnabled: () => Boolean(k.key),
        supports: (ref, e) => Boolean(youtubeWatchUrl(ref)) || Boolean(e?.media),
        async understand(ref, opts, ctx) {
          const read = async (media: Media, w: Window) =>
            readAnswer(await ask(model, k.key, buildGeminiBody(media, w, opts, env), id, ctx), w, {
              producer: id,
              label: id,
              hears: true,
            });
          const link = youtubeWatchUrl(ref);
          const shared = { ref, rungId: id, model, transcript: opts.transcript, language: opts.language };
          if (link) {
            const size = opts.transcript ? WINDOW_WITH_TRANSCRIPT_SEC : WINDOW_SEC;
            const pieces = windowsFor(opts.durationSec, size);
            return watchPieces(pieces, (w) => read({ fileUri: link }, w), { ...shared, durationSec: opts.durationSec }, ctx);
          }
          if (!opts.openMedia) throw new Vid2ContextError('no-provider', `${id}: only YouTube links can be watched here.`);
          const file = await opts.openMedia();
          return watchPieces(
            file.clips({ maxSec: CLIP_SEC }),
            (c) => read({ mimeType: 'video/mp4', data: toBase64(c.video) }, c),
            { ...shared, durationSec: file.durationSec },
            ctx,
          );
        },
      };
    }),
  );
}
