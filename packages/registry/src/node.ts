import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { VideoOpener } from '@vid2context/core';
import { type Ctx, createContext, type Env, Registry } from '@vid2context/core';
import { splitOnSilence } from '@vid2context/ffmpeg';
import { providerPackages, providers } from './generated/node.ts';
import { youtubeProxyFetch } from './proxy.ts';

export { isYouTubeHost, parseProxyList, youtubeProxyFetch } from './proxy.ts';
export { providerPackages, providers };

/**
 * Registry of every provider package that supports the node runtime, with the
 * ffmpeg splitter for long audio in containers the built-in splitters cannot
 * cut (X's m4a, opus, webm). It is used only when ffmpeg and ffprobe are found.
 * `openVideo` lets video mode download a video, cut clips and read frames.
 */
export function createRegistry(): Registry {
  // Loaded on first use: most runs never watch a video.
  const openVideo: VideoOpener = async (ref, ctx, data) => {
    const frames = await import('@vid2context/provider-visual-frames/node');
    return frames.openVideo(ref, ctx, (env) => registry.visualRungs(env), data);
  };
  const registry = new Registry(providers, 'node', { splitters: [splitOnSilence], openVideo });
  return registry;
}

/**
 * Context for Node: process.env, global fetch, stderr logging. With
 * YOUTUBE_PROXY set, YouTube requests (and only those) go through the proxy
 * (see proxy.ts); every other request uses the global fetch directly.
 */
export function createNodeContext(opts: { env?: Env; signal?: AbortSignal } = {}): Ctx {
  const env = opts.env ?? (process.env as Env);
  return createContext({ runtime: 'node', env, fetch: youtubeProxyFetch(env), signal: opts.signal });
}

/**
 * Load keys from env files into process.env: VID2CONTEXT_ENV_FILE when set,
 * then ./.env in the current directory. Variables already set in the shell
 * win. Returns the files that were loaded (paths only, never values).
 */
export function loadEnvFiles(cwd: string = process.cwd()): string[] {
  const candidates = [process.env.VID2CONTEXT_ENV_FILE, resolve(cwd, '.env')].filter((p): p is string => Boolean(p));
  const loaded: string[] = [];
  for (const file of [...new Set(candidates.map((p) => resolve(cwd, p)))]) {
    if (!existsSync(file)) continue;
    process.loadEnvFile(file);
    loaded.push(file);
  }
  return loaded;
}
