/**
 * Watching a video, as opposed to only reading its transcript. The pipeline's
 * `video` mode runs this stage:
 *
 *   1. the video rung chain: multimodal models that take the video itself
 *      (picture, and sound where the model can hear)
 *   2. when none could, frames: sample the picture on this machine and read
 *      each distinct frame with a vision model or local OCR
 *
 * Core stays runtime-neutral. What needs ffmpeg and a filesystem comes from
 * the registry: `Registry.openVideo`, which the Node registry sets. Without it
 * (Workers, the browser) only rungs that take a URL can run.
 */
import { attemptsOf, runChain } from './chain.ts';
import { Vid2ContextError } from './errors.ts';
import type { ChainOptions, VideoRung, VideoUnderstandingResult } from './provider.ts';
import type { Attempt, Ctx, Env, Transcript, VideoMetadata, VideoRef, VisualNote } from './types.ts';

/** A piece of the video, re-encoded small enough to send to a model. */
export interface VideoClip {
  startSec: number;
  endSec: number;
  /** mp4 (H.264, AAC when the video has sound). */
  video: Uint8Array;
  /** The same stretch's sound as mp3, for models that take audio as a separate part. Absent for silent video. */
  audio?: Uint8Array;
}

/** A video opened on this machine: downloaded when the ref is a URL. */
export interface VideoFile {
  durationSec: number;
  hasAudio: boolean;
  /** Cut the video into consecutive clips of at most `maxSec`, each encoded when it is asked for. */
  clips(opts: { maxSec: number }): AsyncIterable<VideoClip>;
  /** Read sampled frames with the visual rungs (vision models, then local OCR). */
  readFrames(opts: { chain?: ChainOptions }): Promise<{ notes: VisualNote[]; attempts: Attempt[] }>;
  /** Delete everything that was written for this video. */
  close(): Promise<void>;
}

/** `data`: the video itself, when the caller has it (an upload) and there is no link or path to open. */
export type VideoOpener = (ref: VideoRef, ctx: Ctx, data?: Uint8Array) => Promise<VideoFile>;

export interface WatchOptions {
  language?: string;
  /** What to look for ("prices and spec sheets"). */
  focus?: string;
  /** Ask the model for a transcript too. The pipeline sets it when the video has no captions. */
  transcript?: boolean;
  metadata?: VideoMetadata;
  chain?: ChainOptions;
}

/** Watching takes minutes, not seconds: several clips in a row, or one long video. */
const DEFAULT_WATCH_RUNG_TIMEOUT_MS = 15 * 60_000;

const HINT =
  'Add a free key for a model that watches video: GEMINI_API_KEY (https://aistudio.google.com/apikey) or OPENROUTER_API_KEY (https://openrouter.ai/keys). Without a key, frames are read on this machine, which needs the Node version, ffmpeg and, for links, yt-dlp.';

function chainFor(chain: ChainOptions | undefined, env: Env): ChainOptions {
  if (chain?.rungTimeoutMs !== undefined || env.VID2CONTEXT_RUNG_TIMEOUT_MS?.trim()) return chain ?? {};
  return { ...chain, rungTimeoutMs: DEFAULT_WATCH_RUNG_TIMEOUT_MS };
}

/**
 * Watch one video. Returns the notes (never empty) and, when asked for and
 * possible, a transcript. Throws with every attempt attached when neither a
 * video model nor frames worked.
 */
export async function watchVideo(
  deps: { rungs: VideoRung[]; openVideo?: VideoOpener },
  ref: VideoRef,
  opts: WatchOptions,
  ctx: Ctx,
): Promise<{ notes: VisualNote[]; transcript?: Transcript; attempts: Attempt[] }> {
  const attempts: Attempt[] = [];
  let failure: unknown;
  let opened: Promise<VideoFile> | undefined;
  const { openVideo } = deps;
  // Opened at most once, and only when a rung or the frame reader needs the bytes.
  const openMedia = openVideo
    ? () => {
        opened ??= openVideo(ref, ctx);
        return opened;
      }
    : undefined;
  const rungs = deps.rungs.filter((r) => r.supports(ref, { media: Boolean(openMedia) }));
  try {
    try {
      const res = await runChain<VideoRung, VideoUnderstandingResult>(
        'video',
        rungs,
        (r) =>
          r.understand(
            ref,
            {
              language: opts.language,
              focus: opts.focus,
              transcript: opts.transcript,
              durationSec: opts.metadata?.durationSec,
              openMedia,
            },
            ctx,
          ),
        chainFor(opts.chain, ctx.env),
        ctx,
      );
      attempts.push(...res.attempts);
      for (const detail of res.value.warnings ?? []) {
        attempts.push({ id: res.rung.id, stage: 'video', outcome: 'error', reason: 'partial', detail });
      }
      return { notes: res.value.visual, transcript: res.value.transcript, attempts };
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      attempts.push(...attemptsOf(err));
      failure = err;
    }
    if (openMedia) {
      const started = Date.now();
      try {
        const file = await openMedia();
        const res = await file.readFrames({ chain: opts.chain });
        attempts.push(...summarizeFrameAttempts(res.attempts));
        if (res.notes.length > 0) return { notes: res.notes, attempts };
        failure = new Vid2ContextError(
          'upstream',
          'The frames have no readable text, and no vision model was available to describe them.',
        );
        attempts.push({ id: 'frames', stage: 'visual', outcome: 'empty', detail: 'Nothing readable in the sampled frames.' });
      } catch (err) {
        if (ctx.signal?.aborted) throw err;
        const inner = attemptsOf(err);
        attempts.push(...summarizeFrameAttempts(inner), {
          id: 'frames',
          stage: 'visual',
          outcome: 'error',
          reason: err instanceof Vid2ContextError ? err.code : 'error',
          detail: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          ms: Date.now() - started,
        });
        failure = err;
      }
    }
    // A key someone just added and got wrong explains the failure better than whatever was tried after it.
    const rejected = attempts.find((a) => a.stage === 'video' && a.reason?.startsWith('auth'));
    if (rejected) {
      throw Object.assign(
        new Vid2ContextError('auth', `The key for ${rejected.id} was rejected. ${rejected.detail ?? ''}`.trim(), {
          stage: 'video',
          hint: 'Check that the key is complete, active and allowed to use this model, or remove it.',
          cause: failure,
        }),
        { attempts },
      );
    }
    const tried = attempts.some((a) => a.outcome === 'error');
    // The file itself, or ffmpeg, is the problem: another model would not help, and the error says what would.
    const unreadable = failure instanceof Vid2ContextError && failure.code === 'unavailable' ? failure.hint : undefined;
    throw Object.assign(
      new Vid2ContextError(
        tried ? 'all-rungs-failed' : 'no-provider',
        tried
          ? `Nothing could watch ${ref.id}. ${failure instanceof Error ? failure.message : ''}`.trim()
          : `No model here can watch ${ref.id}.`,
        { stage: 'video', hint: unreadable ?? HINT, cause: failure },
      ),
      { attempts },
    );
  } finally {
    const file = await opened?.catch(() => undefined);
    await file?.close();
  }
}

/** One attempt per rung and outcome instead of one per frame (40 frames would bury everything else). */
export function summarizeFrameAttempts(attempts: Attempt[]): Attempt[] {
  const groups = new Map<string, { first: Attempt; count: number; ms: number }>();
  for (const a of attempts) {
    const key = `${a.id}|${a.outcome}|${a.reason ?? ''}`;
    const g = groups.get(key);
    if (g) {
      g.count++;
      g.ms += a.ms ?? 0;
    } else groups.set(key, { first: a, count: 1, ms: a.ms ?? 0 });
  }
  return [...groups.values()].map(({ first, count, ms }) => ({
    ...first,
    detail: `${count} frame${count === 1 ? '' : 's'}${first.detail ? `: ${first.detail}` : ''}`,
    ms,
  }));
}
