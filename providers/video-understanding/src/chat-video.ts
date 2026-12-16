/**
 * Models that take video through an OpenAI-compatible /chat/completions API,
 * as a `video_url` content part. The video is sent as short mp4 clips in data
 * URLs, so these need a machine that can open it (`openMedia`).
 *
 *   openrouter  free    OPENROUTER_API_KEY: the best free video models in the live catalog, or OPENROUTER_VIDEO_MODEL
 *   nvidia      free    NVIDIA_API_KEY: Nemotron 3 Nano Omni, which also hears
 *   custom      either  VIDEO_BASE_URL + VIDEO_MODEL: your own server (vLLM, SGLang, llama.cpp) or any hosted API of this shape
 *
 * llama.cpp's server names the part `input_video` instead; VIDEO_SERVER=llama.cpp selects that.
 */
import {
  type Ctx,
  type Env,
  errorFromResponse,
  fetchWithTimeout,
  keyPool,
  pooledService,
  type Tier,
  Vid2ContextError,
  type VideoClip,
  type VideoRung,
} from '@vid2context/core';
import { ATTRIBUTION_HEADERS, OPENROUTER_BASE, type OpenRouterModel, scoreModel } from '@vid2context/provider-llm-openrouter';
import { toBase64 } from './base64.ts';
import { readAnswer } from './parse.ts';
import { watchPrompt, watchSchema } from './prompt.ts';
import { watchPieces } from './windows.ts';

/** NVIDIA documents two minutes as the longest video its omni model takes; the open models are trained on similar lengths. */
const CLIP_SEC = 120;
/** One request per clip, and OpenRouter's free models allow 50 requests a day: 15 clips are 30 minutes. */
const DEFAULT_MAX_CLIPS = 15;
/** Free models tried per video before the rung gives up. */
const MAX_CANDIDATES = 3;
const CATALOG_MS = 60 * 60_000;

/** How the sound reaches the model. */
type Sound =
  /** Not at all. */
  | 'none'
  /** The server reads it from the video (vLLM's use_audio_in_video switch). */
  | 'in-video'
  /** As its own input_audio part next to the video. */
  | 'audio-part';

interface Target {
  url: string;
  model: string;
  key?: string;
  headers?: Record<string, string>;
  sound: Sound;
  /** llama.cpp's server: an `input_video` part, and answers held to the JSON schema, which small models need. */
  llamaCpp?: boolean;
}

export function buildChatBody(
  t: Pick<Target, 'model' | 'sound' | 'llamaCpp'>,
  clip: VideoClip,
  opts: { language?: string; focus?: string; transcript?: boolean },
): { body: Record<string, unknown>; hears: boolean } {
  const hears = t.sound !== 'none' && Boolean(clip.audio);
  const video = toBase64(clip.video);
  const content: Record<string, unknown>[] = [
    t.llamaCpp
      ? { type: 'input_video', input_video: { data: video } }
      : { type: 'video_url', video_url: { url: `data:video/mp4;base64,${video}` } },
  ];
  if (hears && t.sound === 'audio-part' && clip.audio) {
    content.push({ type: 'input_audio', input_audio: { data: toBase64(clip.audio), format: 'mp3' } });
  }
  content.push({ type: 'text', text: watchPrompt({ ...opts, hears, durationSec: clip.endSec - clip.startSec }) });
  return {
    hears,
    body: {
      model: t.model,
      messages: [{ role: 'user', content }],
      max_tokens: 16_000,
      temperature: 0.2,
      ...(t.llamaCpp
        ? {
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'watched', schema: watchSchema({ hears, transcript: opts.transcript }) },
            },
          }
        : {}),
      ...(hears && t.sound === 'in-video' ? { mm_processor_kwargs: { use_audio_in_video: true } } : {}),
    },
  };
}

interface Completion {
  choices?: { message?: { content?: string | { text?: string }[] | null }; finish_reason?: string }[];
  error?: { message?: string; code?: number | string };
}

async function askClip(t: Target, clip: VideoClip, opts: Parameters<typeof buildChatBody>[2], label: string, ctx: Ctx) {
  const { body, hears } = buildChatBody(t, clip, opts);
  const res = await fetchWithTimeout(
    ctx,
    t.url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(t.key ? { authorization: `Bearer ${t.key}` } : {}),
        ...t.headers,
      },
      body: JSON.stringify(body),
    },
    5 * 60_000,
  );
  if (!res.ok) throw await errorFromResponse(res, label);
  const json = (await res.json()) as Completion;
  // OpenRouter reports a provider's failure inside a 200.
  if (json.error) {
    const limited = Number(json.error.code) === 429;
    throw new Vid2ContextError(limited ? 'rate-limited' : 'upstream', `${label}: ${json.error.message ?? 'error'}`);
  }
  const choice = json.choices?.[0];
  const content = choice?.message?.content;
  const text = typeof content === 'string' ? content : (content ?? []).map((p) => p.text ?? '').join('');
  if (!text.trim() || choice?.finish_reason === 'length') {
    throw new Vid2ContextError('upstream', `${label}: no complete answer (${choice?.finish_reason ?? 'empty'}).`);
  }
  return { text, hears };
}

function maxClips(env: Env): number {
  const n = Number(env.VIDEO_MAX_CLIPS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_CLIPS;
}

interface Lane {
  service: string;
  model: string;
  tier: Tier;
  priority: number;
  quality: number;
  requires: string[];
  enabled: boolean;
  hears: boolean;
  /** The models to try, in order: one, or the live free list. */
  targets: (ctx: Ctx) => Promise<Target[]>;
}

function rungFor(lane: Lane, env: Env, provider: string): VideoRung {
  const id = `video/${lane.service}/${lane.model}`;
  return {
    id,
    provider,
    service: lane.service,
    model: lane.model,
    tier: lane.tier,
    priority: lane.priority,
    quality: lane.quality,
    capabilities: ['visual-notes', ...(lane.hears ? ['transcript', 'audio'] : [])],
    requires: lane.requires,
    isEnabled: () => lane.enabled,
    supports: (_ref, e) => Boolean(e?.media),
    async understand(ref, opts, ctx) {
      if (!opts.openMedia) throw new Vid2ContextError('no-provider', `${id} needs the video file, which cannot be opened here.`);
      const file = await opts.openMedia();
      const cap = maxClips(env);
      const needed = Math.ceil(file.durationSec / CLIP_SEC);
      if (needed > cap) {
        throw new Vid2ContextError('too-large', `${id}: the video needs ${needed} clips and the limit is ${cap}.`, {
          hint: 'Raise VIDEO_MAX_CLIPS (one request per 2-minute clip), or set GEMINI_API_KEY: Gemini watches long YouTube videos by link.',
        });
      }
      let failure: unknown;
      for (const t of await lane.targets(ctx)) {
        const label = t.model === lane.model ? id : `${id} (${t.model})`;
        try {
          return await watchPieces(
            file.clips({ maxSec: CLIP_SEC }),
            async (clip) => {
              const a = await askClip(t, clip, opts, label, ctx);
              return readAnswer(a.text, clip, { producer: `video/${lane.service}/${t.model}`, label, hears: a.hears });
            },
            {
              ref,
              rungId: id,
              model: t.model,
              transcript: opts.transcript && t.sound !== 'none',
              language: opts.language,
              durationSec: file.durationSec,
            },
            ctx,
          );
        } catch (err) {
          // A rejected key fails for every model on it.
          if (ctx.signal?.aborted || (err instanceof Vid2ContextError && err.code === 'auth')) throw err;
          ctx.log.warn('video model failed, trying the next one', { model: t.model, error: String(err) });
          failure = err;
        }
      }
      throw failure ?? new Vid2ContextError('not-found', `${id}: no free model takes video right now.`);
    },
  };
}

// ---------------------------------------------------------------- OpenRouter

/** Free models that take video, best first. One that also hears beats one that does not. */
export function rankFreeVideoModels(models: OpenRouterModel[], nowSec: number): { id: string; hears: boolean }[] {
  return models
    .filter(
      (m) =>
        m.id.endsWith(':free') &&
        m.architecture?.input_modalities?.includes('video') &&
        (m.architecture.output_modalities ?? ['text']).includes('text'),
    )
    .map((m) => ({ id: m.id, hears: Boolean(m.architecture?.input_modalities?.includes('audio')), score: scoreModel(m, nowSec) }))
    .sort((a, b) => Number(b.hears) - Number(a.hears) || b.score - a.score || a.id.localeCompare(b.id))
    .map(({ id, hears }) => ({ id, hears }));
}

const catalogs = new Map<string, { at: number; models: OpenRouterModel[] }>();

export function clearVideoCatalog(): void {
  catalogs.clear();
}

async function catalog(base: string, ctx: Ctx): Promise<OpenRouterModel[]> {
  const hit = catalogs.get(base);
  if (hit && Date.now() - hit.at < CATALOG_MS) return hit.models;
  const res = await fetchWithTimeout(ctx, `${base}/models`, { headers: { accept: 'application/json' } }, 20_000);
  if (!res.ok) throw await errorFromResponse(res, 'openrouter models');
  const models = ((await res.json()) as { data?: OpenRouterModel[] }).data ?? [];
  catalogs.set(base, { at: Date.now(), models });
  return models;
}

function openrouterLanes(env: Env): Lane[] {
  const base = (env.OPENROUTER_BASE_URL || OPENROUTER_BASE).replace(/\/+$/, '');
  const url = `${base}/chat/completions`;
  const chosen = list(env.OPENROUTER_VIDEO_MODEL);
  const keys = keyPool(env, 'OPENROUTER_API_KEY');
  const slots = keys.length > 0 ? keys : [{ key: '', envVar: 'OPENROUTER_API_KEY', index: 0 }];
  return slots.flatMap((k) => {
    const common = {
      service: pooledService('openrouter', k.index),
      requires: [k.envVar],
      enabled: Boolean(k.key),
      hears: true,
    };
    const target = (model: string, hears: boolean): Target => ({
      url,
      model,
      key: k.key,
      headers: ATTRIBUTION_HEADERS,
      sound: hears ? 'audio-part' : 'none',
    });
    if (chosen.length > 0) {
      return chosen.map(
        (model, i): Lane => ({
          ...common,
          model,
          tier: model.endsWith(':free') ? 'free' : 'paid',
          priority: 20 + i,
          quality: 4,
          targets: async (ctx) => {
            const known = (await catalog(base, ctx)).find((m) => m.id === model);
            return [target(model, Boolean(known?.architecture?.input_modalities?.includes('audio')))];
          },
        }),
      );
    }
    return [
      {
        ...common,
        model: 'free-auto',
        tier: 'free' as const,
        priority: 20,
        quality: 3,
        targets: async (ctx: Ctx) =>
          rankFreeVideoModels(await catalog(base, ctx), Math.floor(Date.now() / 1000))
            .slice(0, MAX_CANDIDATES)
            .map((m) => target(m.id, m.hears)),
      },
    ];
  });
}

// ---------------------------------------------------------------- NVIDIA and custom servers

const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';

function nvidiaLanes(env: Env): Lane[] {
  const chosen = list(env.NVIDIA_VIDEO_MODEL);
  const models = chosen.length > 0 ? chosen : ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'];
  const keys = keyPool(env, 'NVIDIA_API_KEY');
  const slots = keys.length > 0 ? keys : [{ key: '', envVar: 'NVIDIA_API_KEY', index: 0 }];
  return models.flatMap((model, mi) =>
    slots.map((k): Lane => {
      const hears = /omni/i.test(model);
      return {
        service: pooledService('nvidia', k.index),
        model,
        tier: 'free',
        priority: 30 + mi,
        quality: 3,
        requires: [k.envVar],
        enabled: Boolean(k.key),
        hears,
        targets: async () => [{ url: NVIDIA_URL, model, key: k.key, sound: hears ? 'in-video' : 'none' }],
      };
    }),
  );
}

/** Whether a base URL is on this machine or a private network, so the video does not leave it. */
export function isPrivateBase(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return (
    /^(localhost|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|::1)$/i.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])(\.\d+){2}$/.test(host)
  );
}

function customLanes(env: Env): Lane[] {
  const base = env.VIDEO_BASE_URL?.trim().replace(/\/+$/, '') ?? '';
  const models = list(env.VIDEO_MODEL);
  const local = !base || isPrivateBase(base);
  const hears = env.VIDEO_HEARS_AUDIO === '1';
  const llamaCpp = env.VIDEO_SERVER?.trim().toLowerCase() === 'llama.cpp';
  const sound: Sound = !hears ? 'none' : llamaCpp ? 'audio-part' : 'in-video';
  return (models.length > 0 ? models : ['your-model']).map(
    (model, i): Lane => ({
      service: 'custom',
      model,
      tier: local ? 'local' : 'paid',
      priority: 10 + i,
      quality: 4,
      requires: ['VIDEO_BASE_URL', 'VIDEO_MODEL'],
      enabled: Boolean(base) && models.length > 0,
      hears,
      targets: async () => [
        {
          url: `${base}/chat/completions`,
          model,
          key: env.VIDEO_API_KEY?.trim() || undefined,
          sound,
          llamaCpp,
        },
      ],
    }),
  );
}

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function chatVideoRungs(env: Env, provider: string): VideoRung[] {
  return [...customLanes(env), ...openrouterLanes(env), ...nvidiaLanes(env)].map((l) => rungFor(l, env, provider));
}
