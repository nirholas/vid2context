/** Watch a video piece by piece and put the answers together, keeping what worked when a later piece fails. */
import { type Ctx, formatTimestamp, Vid2ContextError, type VideoRef, type VideoUnderstandingResult } from '@vid2context/core';
import type { Watched, Window } from './parse.ts';

export async function watchPieces<P extends Window>(
  pieces: Iterable<P> | AsyncIterable<P>,
  watch: (piece: P) => Promise<Watched>,
  o: { ref: VideoRef; rungId: string; model: string; transcript?: boolean; durationSec?: number; language?: string },
  ctx: Ctx,
): Promise<VideoUnderstandingResult> {
  const parts: Watched[] = [];
  const warnings: string[] = [];
  let last = 0;
  for await (const piece of pieces) {
    try {
      parts.push(await watch(piece));
      last = piece.endSec;
    } catch (err) {
      // Nothing yet, or the caller gave up: let the next rung start over. Otherwise keep the part that was watched.
      if (parts.length === 0 || ctx.signal?.aborted) throw err;
      const why = err instanceof Error ? err.message : String(err);
      const rest = `${formatTimestamp(last)} to ${o.durationSec ? formatTimestamp(o.durationSec) : 'the end'}`;
      warnings.push(`Not watched: ${rest}. ${why.slice(0, 200)}`);
      ctx.log.warn('video model stopped part way', { rung: o.rungId, watchedSec: last, error: why });
      break;
    }
  }
  const visual = parts.flatMap((p) => p.notes);
  if (visual.length === 0) {
    throw new Vid2ContextError('upstream', `${o.rungId}: the model returned no usable notes about the video.`);
  }
  // A transcript that stops half way would pass for the whole thing; speech-to-text can still do it properly.
  const segments = o.transcript && warnings.length === 0 ? parts.flatMap((p) => p.segments) : [];
  return {
    visual,
    model: o.model,
    ...(warnings.length ? { warnings } : {}),
    ...(segments.length
      ? {
          transcript: {
            ref: o.ref,
            language: parts.find((p) => p.language)?.language ?? o.language ?? 'und',
            origin: 'video-model' as const,
            producer: o.rungId,
            model: o.model,
            segments,
            createdAt: new Date().toISOString(),
          },
        }
      : {}),
  };
}
