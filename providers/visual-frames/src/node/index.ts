/**
 * `@vid2context/provider-visual-frames/node`: the frame pipeline (Node only).
 * Edge builds never import this subpath.
 *
 *   extractVisualNotes(input, opts, ctx)
 *     input    a local video file, a file:// URL, or an http(s) URL yt-dlp can download
 *     1. sample frames at scene changes with interval limits (ffmpeg)
 *     2. collapse consecutive look-alikes by dHash, keep the sharpest of each run
 *     3. keep at most maxFrames: biggest changes, spread across the duration
 *     4. read each frame through the visual rung chain (runChain), free first
 *     5. sort notes by time and merge consecutive near-identical text
 *
 * Keyless OVH allows about 2 requests a minute. Its rung spaces requests and
 * the chain moves on; when every rung is resting, the pipeline waits for the
 * next slot (up to maxWaitSec) instead of dropping the frame.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Attempt,
  attemptsOf,
  type ChainOptions,
  type Ctx,
  rankRungs,
  runChain,
  Vid2ContextError,
  type VisualNote,
  type VisualRung,
} from '@vid2context/core';
import { dataHome } from '@vid2context/ffmpeg';
import { nodeVisualProvider } from '../node-provider.ts';
import { DEFAULT_HASH_THRESHOLD, dedupeFrames, mergeNotes, selectBudget } from '../select.ts';
import { usingTesseract } from '../tesseract.ts';
import { downloadVideo } from './download.ts';
import { resolveSampleOptions, type SampledFrames, type SampleOptions, sampleFrames } from './sample.ts';

export { commonArgs, downloadArgs, downloadVideo, VIDEO_FORMAT, WATCH_FORMAT } from './download.ts';
export {
  framesFromThumbs,
  parseDuration,
  resolveSampleOptions,
  SAMPLE_DEFAULTS,
  type SampledFrames,
  type SampleOptions,
  sampleFrames,
  samplingArgs,
  selectExpression,
} from './sample.ts';
export { clipArgs, openVideo, readFramesWith } from './video-file.ts';

export interface ExtractVisualOptions extends SampleOptions {
  /** Most frames sent to rungs. Default 40. */
  maxFrames?: number;
  /** dHash Hamming distance (of 64 bits) at or under which consecutive frames are the same picture. Default 12. */
  hashThreshold?: number;
  /** Chain options for the visual rungs (policy, only, skip, needs). */
  chain?: ChainOptions;
  /** Visual rungs to use. Default: this package's rungs; pass `registry.visualRungs(env)` to include every visual provider. */
  rungs?: VisualRung[];
  /** Longest wait for a rate-limited rung when no other rung can read a frame. Default 120 s; 0 skips the frame instead. */
  maxWaitSec?: number;
  /** Stop reading after this many seconds and keep the notes so far. Default: no limit. */
  budgetSec?: number;
  /** Sampled frames kept between calls on the same video with the same sampling options. The caller deletes `dir`. */
  shared?: { dir: string; sampled?: Promise<SampledFrames> };
}

export interface VisualFrameInfo {
  /** When the picture first appeared. */
  atSec: number;
  /** dHash, 16 hex characters. */
  hash: string;
  /** The rung that read the frame; absent when every rung failed. */
  sentTo?: string;
}

export interface ExtractVisualResult {
  notes: VisualNote[];
  /** The distinct frames that were sent to rungs, in time order. */
  frames: VisualFrameInfo[];
  attempts: Attempt[];
  durationSec?: number;
}

export const DEFAULT_MAX_FRAMES = 40;
const DEFAULT_MAX_WAIT_SEC = 120;
const MAX_RETRIES_PER_FRAME = 3;
/** Core cools a rate-limited rung for 60 s when the service gives no Retry-After. */
const UNKNOWN_COOLDOWN_MS = 60_000;
/** Slack after a rung's rest ends, so the retry never lands a moment too early. */
const WAKE_MARGIN_MS = 500;

/**
 * How long core's chain rests a rung after this error: max(Retry-After, 5) s
 * for `rate-limited` (60 s without Retry-After), else 0. Mirrors cooldownFor
 * in packages/core/src/chain.ts, which is not exported.
 */
export function restMsAfter(err: unknown): number {
  if (!(err instanceof Vid2ContextError) || err.code !== 'rate-limited') return 0;
  return Math.max(err.retryAfterSec ?? UNKNOWN_COOLDOWN_MS / 1000, 5) * 1000;
}

/** Milliseconds until the first resting rung is usable again (undefined when none is known to rest). */
export function nextWakeMs(restingUntil: Map<string, number>, rungIds: string[], now = Date.now()): number | undefined {
  const waits = rungIds.map((id) => (restingUntil.get(id) ?? 0) - now).filter((ms) => ms > 0);
  return waits.length > 0 ? Math.min(...waits) : undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** True when a failed chain run only met resting rungs (throttled or rate-limited), so waiting can help. */
export function onlyRateLimited(attempts: Attempt[]): boolean {
  return (
    attempts.length > 0 &&
    attempts.every((a) => (a.outcome === 'skipped' && a.reason === 'cooldown') || a.reason?.startsWith('rate-limited'))
  );
}

function localPath(input: string): string {
  return /^file:\/\//i.test(input) ? fileURLToPath(input) : input;
}

export function extractVisualNotes(input: string, opts: ExtractVisualOptions, ctx: Ctx): Promise<ExtractVisualResult> {
  return usingTesseract(() => extract(input, opts, ctx));
}

async function extract(input: string, opts: ExtractVisualOptions, ctx: Ctx): Promise<ExtractVisualResult> {
  const maxFrames = opts.maxFrames ?? DEFAULT_MAX_FRAMES;
  if (!Number.isInteger(maxFrames) || maxFrames < 1) {
    throw new Vid2ContextError('bad-request', `maxFrames must be a positive integer, got ${maxFrames}.`, {
      hint: 'Pass maxFrames: 40, for example.',
    });
  }
  const hashThreshold = opts.hashThreshold ?? DEFAULT_HASH_THRESHOLD;
  if (!Number.isInteger(hashThreshold) || hashThreshold < 0 || hashThreshold > 64) {
    throw new Vid2ContextError('bad-request', `hashThreshold must be an integer from 0 to 64, got ${hashThreshold}.`, {
      hint: 'The default is 12.',
    });
  }
  const sample = resolveSampleOptions(opts);
  const chain = opts.chain ?? {};
  const maxWaitMs = Math.max(0, opts.maxWaitSec ?? DEFAULT_MAX_WAIT_SEC) * 1000;
  const rungs = opts.rungs ?? nodeVisualProvider.rungs(ctx.env);
  if (rankRungs(rungs, chain, ctx.env).length === 0) {
    throw new Vid2ContextError('no-provider', 'No visual rung is enabled, so no frame could be read.', {
      hint: 'Leave TESSERACT_ENABLED unset (local OCR), set OLLAMA_VISION_MODEL or GEMINI_API_KEY, or allow keyless OVH (unset VID2CONTEXT_KEYLESS=0). The local-only policy needs tesseract or Ollama.',
    });
  }

  const tmp = join(dataHome(ctx.env), 'cache', `visual-${randomUUID()}`);
  const shared = opts.shared;
  const framesDir = shared?.dir ?? join(tmp, 'frames');
  await mkdir(framesDir, { recursive: true });
  try {
    const source = /^https?:\/\//i.test(input) ? await downloadVideo(input, tmp, ctx) : localPath(input);
    const sampling = shared?.sampled ?? sampleFrames(source, framesDir, sample, ctx);
    if (shared) shared.sampled = sampling;
    const sampled = await sampling;
    const distinct = dedupeFrames(sampled.frames, hashThreshold);
    const chosen = selectBudget(distinct, maxFrames, sampled.durationSec);
    ctx.log.info('visual frames', { sampled: sampled.frames.length, distinct: distinct.length, reading: chosen.length });

    const notes: VisualNote[] = [];
    const frames: VisualFrameInfo[] = [];
    const attempts: Attempt[] = [];
    const restingUntil = new Map<string, number>();
    const read = async (rung: VisualRung, frame: { data: Uint8Array; mimeType: string; atSec: number }) => {
      try {
        return await rung.read(frame, ctx);
      } catch (err) {
        const rest = restMsAfter(err);
        if (rest > 0) restingUntil.set(rung.id, Date.now() + rest);
        throw err;
      }
    };
    let lastError: unknown;
    const deadline = opts.budgetSec === undefined ? Number.POSITIVE_INFINITY : Date.now() + opts.budgetSec * 1000;
    for (const [i, d] of chosen.entries()) {
      if (Date.now() > deadline) break;
      const file = sampled.files[d.best.index];
      if (!file) continue;
      const frame = { data: new Uint8Array(await readFile(file)), mimeType: 'image/jpeg', atSec: d.atSec };
      const info: VisualFrameInfo = { atSec: d.atSec, hash: d.hash };
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await runChain('visual', rungs, (rung) => read(rung, frame), chain, ctx);
          attempts.push(...res.attempts);
          notes.push(...res.value);
          info.sentTo = res.rung.id;
          break;
        } catch (err) {
          const tried = attemptsOf(err);
          attempts.push(...tried);
          lastError = err;
          if (ctx.signal?.aborted) throw err;
          const wake = nextWakeMs(
            restingUntil,
            rankRungs(rungs, chain, ctx.env).map((r) => r.id),
          );
          const waitMs = Math.min(maxWaitMs, (wake ?? UNKNOWN_COOLDOWN_MS) + WAKE_MARGIN_MS);
          if (attempt >= MAX_RETRIES_PER_FRAME || maxWaitMs === 0 || Date.now() + waitMs > deadline || !onlyRateLimited(tried)) {
            ctx.log.warn('no visual rung could read a frame', {
              atSec: d.atSec,
              error: err instanceof Error ? err.message : String(err),
            });
            break;
          }
          ctx.log.info('every visual rung is rate-limited; waiting for the next slot', {
            atSec: d.atSec,
            waitSec: Math.ceil(waitMs / 1000),
          });
          await sleep(waitMs, ctx.signal);
        }
      }
      frames.push(info);
      ctx.log.debug('visual frame read', { frame: i + 1, of: chosen.length, atSec: d.atSec, rung: info.sentTo });
    }

    if (chosen.length > 0 && frames.every((f) => !f.sentTo)) {
      throw Object.assign(
        new Vid2ContextError('all-rungs-failed', `No visual rung could read any of the ${chosen.length} frames.`, {
          hint: 'See `attempts` for each failure. Local OCR (tesseract) needs no key or network after install.',
          cause: lastError,
        }),
        { attempts },
      );
    }
    return { notes: mergeNotes(notes), frames, attempts, durationSec: sampled.durationSec };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
