/**
 * Open a video on this machine so it can be watched (core `watch.ts`): a link
 * is downloaded once with yt-dlp at 480p or lower, a local file is used where
 * it is, and uploaded bytes are written to a temporary file. The result cuts clips for video models and reads frames for everyone
 * else. The Node registry hands `openVideo` to the pipeline.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Attempt,
  attemptsOf,
  type ChainOptions,
  type Ctx,
  rankRungs,
  Vid2ContextError,
  type VideoClip,
  type VideoFile,
  type VideoRef,
  type VisualNote,
  type VisualRung,
} from '@vid2context/core';
import { dataHome, extractAudio, locateFfmpeg, type ProbeResult, probe, runProcess } from '@vid2context/ffmpeg';
import { downloadVideo, WATCH_FORMAT, WATCH_FORMAT_RETRY } from './download.ts';
import { type ExtractVisualOptions, type ExtractVisualResult, extractVisualNotes } from './index.ts';

/** Enough for models, which look at one or two frames a second. */
const CLIP_FPS = 2;
/** Keyless vision answers about twice a minute, so it describes a few frames and local OCR reads the rest. */
const KEYLESS_FRAMES = 5;
const KEYLESS_ANSWER_MS = 45_000;
/** It may not hold up the whole result for longer than this, plus the answer it is on. */
const KEYLESS_BUDGET_SEC = 90;

/** ffmpeg arguments for one clip: small H.264 with speech-quality sound, capped so five minutes stay near 13 MB. */
export function clipArgs(input: string, out: string, startSec: number, lengthSec: number): string[] {
  return [
    ...['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'],
    ...['-ss', String(startSec), '-i', input, '-t', String(lengthSec)],
    ...['-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1'],
    ...['-vf', `fps=${CLIP_FPS},scale=w='min(854,iw)':h=-2`, '-pix_fmt', 'yuv420p'],
    ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-maxrate', '250k', '-bufsize', '500k'],
    ...['-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-movflags', '+faststart', out],
  ];
}

function sourceOf(ref: VideoRef): string {
  const url = ref.url ?? ref.input;
  return /^file:/i.test(url) ? fileURLToPath(url) : url;
}

/** The video as a file on this machine. */
async function localPath(ref: VideoRef, dir: string, ctx: Ctx, data?: Uint8Array): Promise<string> {
  if (data) {
    const path = join(dir, 'upload');
    await writeFile(path, data);
    return path;
  }
  const source = sourceOf(ref);
  return /^https?:\/\//i.test(source) ? fetchVideo(source, dir, ctx) : source;
}

/** Probe uploaded bytes. ffprobe's own message names a path on this machine, so the uploader gets a plain one. */
async function probeUpload(path: string, ctx: Ctx): Promise<ProbeResult> {
  try {
    return await probe(path, ctx, { untrusted: true });
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    ctx.log.warn('cannot read an uploaded video', { error: err instanceof Error ? err.message : String(err) });
    throw new Vid2ContextError('unavailable', 'This file is not a video that can be read here.', {
      hint: 'Check that it plays on your computer, or convert it to MP4 (H.264).',
    });
  }
}

async function fetchVideo(url: string, dir: string, ctx: Ctx): Promise<string> {
  try {
    return await downloadVideo(url, dir, ctx, WATCH_FORMAT);
  } catch (err) {
    // Only a refused or broken download is worth a second try, not a missing video or a missing yt-dlp.
    if (ctx.signal?.aborted || !(err instanceof Vid2ContextError) || !['upstream', 'blocked'].includes(err.code)) throw err;
    ctx.log.warn('video download failed, trying another stream', { error: err.message });
    return downloadVideo(url, dir, ctx, WATCH_FORMAT_RETRY);
  }
}

export type FrameReader = (opts: ExtractVisualOptions) => Promise<ExtractVisualResult>;

/**
 * Read the sampled frames, richest reader first. With a vision model of the
 * user's own (local, or a key) every frame goes to it, and local OCR is the
 * fallback. Without one, OCR reads every frame and the keyless model, when
 * allowed, describes a few.
 */
export async function readFramesWith(
  read: FrameReader,
  rungs: VisualRung[],
  chain: ChainOptions,
  ctx: Ctx,
): Promise<{ notes: VisualNote[]; attempts: Attempt[] }> {
  const vision = rankRungs(rungs, { ...chain, needs: ['vision'] }, ctx.env);
  const own = vision.filter((r) => r.tier !== 'keyless');
  const ocr = rungs.filter((r) => r.capabilities.includes('ocr'));
  const attempts: Attempt[] = [];
  const notes: VisualNote[] = [];
  let failure: unknown;
  const run = async (use: VisualRung[], opts: ExtractVisualOptions = {}): Promise<boolean> => {
    if (rankRungs(use, chain, ctx.env).length === 0) return false;
    try {
      const res = await read({ rungs: use, chain, ...opts });
      attempts.push(...res.attempts);
      notes.push(...res.notes);
      return true;
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      attempts.push(...attemptsOf(err));
      failure = err;
      return false;
    }
  };
  if (own.length === 0 || !(await run(own))) {
    await run(ocr);
    await run(
      vision.filter((r) => r.tier === 'keyless'),
      { maxFrames: KEYLESS_FRAMES, budgetSec: KEYLESS_BUDGET_SEC, chain: { ...chain, rungTimeoutMs: KEYLESS_ANSWER_MS } },
    );
  }
  if (notes.length === 0 && failure) throw Object.assign(failure as object, { attempts });
  return { notes: notes.sort((a, b) => a.atSec - b.atSec), attempts };
}

export async function openVideo(
  ref: VideoRef,
  ctx: Ctx,
  visualRungs: (env: Ctx['env']) => VisualRung[],
  data?: Uint8Array,
): Promise<VideoFile> {
  const tmp = join(dataHome(ctx.env), 'cache', `watch-${randomUUID()}`);
  await mkdir(tmp, { recursive: true });
  const close = () => rm(tmp, { recursive: true, force: true });
  try {
    // Fetches the managed build when none is installed; everything below needs it.
    const { ffmpeg } = await locateFfmpeg(ctx, { download: true });
    const path = await localPath(ref, tmp, ctx, data);
    const info = await (data ? probeUpload(path, ctx) : probe(path, ctx));
    const durationSec = info.durationSec ?? 0;
    if (!info.streams.some((s) => s.type === 'video' && !s.isAttachedPic) || durationSec <= 0) {
      throw new Vid2ContextError('unavailable', `${ref.id} has no picture to watch.`, {
        hint: 'Use mode "auto" or "stt" for audio.',
      });
    }
    const hasAudio = info.streams.some((s) => s.type === 'audio');
    const shared = { dir: join(tmp, 'frames') };
    const made = new Map<string, Promise<VideoClip>>();

    const cut = async (startSec: number, endSec: number): Promise<VideoClip> => {
      const out = join(tmp, `clip-${randomUUID()}.mp4`);
      await runProcess(ffmpeg, clipArgs(path, out, startSec, endSec - startSec), {
        label: 'ffmpeg clip',
        signal: ctx.signal,
        timeoutMs: 30 * 60_000,
      });
      const video = new Uint8Array(await readFile(out));
      const audio = hasAudio ? (await extractAudio(out, { format: 'mp3' }, ctx)).data : undefined;
      await rm(out, { force: true });
      return { startSec, endSec, video, ...(audio ? { audio } : {}) };
    };

    return {
      durationSec,
      hasAudio,
      close,
      async *clips({ maxSec }) {
        for (let startSec = 0; startSec < durationSec; startSec += maxSec) {
          const endSec = Math.min(startSec + maxSec, durationSec);
          // A sliver at the end (a duration a little over the limit) is not worth a request of its own.
          if (startSec > 0 && endSec - startSec < 1) return;
          const key = `${startSec}-${endSec}`;
          // Kept, because a second model asks for the same clips when the first one fails.
          let clip = made.get(key);
          if (!clip) {
            clip = cut(startSec, endSec);
            made.set(key, clip);
          }
          yield await clip;
        }
      },
      readFrames: ({ chain }) =>
        readFramesWith((opts) => extractVisualNotes(path, { ...opts, shared }, ctx), visualRungs(ctx.env), chain ?? {}, ctx),
    };
  } catch (err) {
    await close();
    throw err;
  }
}
