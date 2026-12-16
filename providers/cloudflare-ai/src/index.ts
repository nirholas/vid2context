/**
 * Cloudflare Workers AI rungs (tier free: 10,000 neurons per day on every
 * account, reset at 00:00 UTC; checked 2026-11-14).
 *
 *   binding  Inside a Worker, through the AI binding. Enabled by CLOUDFLARE_AI_BINDING
 *            (the binding name, usually AI); the binding is read from ctx.bindings at call time.
 *            stt/cloudflare-binding/<model>, llm/cloudflare-binding/<model>, embed/cloudflare-binding/<model>
 *   rest     Anywhere, with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN: stt/cloudflare/<model>.
 *            The REST LLM and embedding rungs live in providers/llm-free-catalog and providers/embed
 *            (Cloudflare's OpenAI-compatible routes), so they are not duplicated here.
 *
 *   nova-3   @cf/deepgram/nova-3, both ways: speaker labels when stt.diarize is set, and the second
 *            opinion on short audio (core's cross-check.ts), because it is unrelated to Whisper.
 *            Last among the Cloudflare speech-to-text rungs, so ordinary transcription uses Whisper.
 *
 * Model lists: CLOUDFLARE_STT_MODEL, CLOUDFLARE_DIARIZE_MODEL, CLOUDFLARE_EMBED_MODEL,
 * CLOUDFLARE_BINDING_MODEL (comma-separated, in order).
 */
import {
  type ChatStreamEvent,
  defineProvider,
  type EmbedProvider,
  type EmbedRung,
  type Env,
  type LlmProvider,
  type LlmRung,
  type StreamingLlmRung,
  type SttProvider,
  type SttRung,
} from '@vid2context/core';
import { EMBED_DIMENSIONS, embedTexts } from './embed.ts';
import { chat, streamChat } from './llm.ts';
import { isDeepgramModel, LEGACY_WHISPER, transcribe } from './stt.ts';
import { REST_BASE_URL, type Transport } from './transport.ts';

export { EMBED_DIMENSIONS, embedTexts } from './embed.ts';
export { answerText, buildChatInput, chat, parseSse, streamChat } from './llm.ts';
export {
  deepgramQuery,
  isDeepgramModel,
  parseDeepgram,
  parseLegacy,
  parseTurbo,
  segmentsFromWords,
  transcribe,
} from './stt.ts';
export {
  type AiBinding,
  errorFromBinding,
  getAiBinding,
  mapCloudflareCode,
  REST_BASE_URL,
  runModel,
  type Transport,
} from './transport.ts';

export const BINDING_SERVICE = 'cloudflare-binding';
export const REST_SERVICE = 'cloudflare';

export const DEFAULT_STT_MODELS = ['@cf/openai/whisper-large-v3-turbo', '@cf/openai/whisper'];
/** Diarizing speech-to-text. */
export const DEFAULT_DIARIZE_MODELS = ['@cf/deepgram/nova-3'];
export const DEFAULT_EMBED_MODEL = '@cf/baai/bge-m3';
export const DEFAULT_BINDING_MODELS = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/openai/gpt-oss-120b',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
];

interface LlmSpec {
  quality: number;
  contextTokens?: number;
  /** response_format json_object listed in the model schema and verified with a recorded response. */
  json: boolean;
}

/** Context windows from the Workers AI model catalog; JSON mode verified by recordings (2026-11-14). */
const LLM_SPECS: Record<string, LlmSpec> = {
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { quality: 4, contextTokens: 24_000, json: true },
  '@cf/openai/gpt-oss-120b': { quality: 4, contextTokens: 128_000, json: true },
  '@cf/meta/llama-4-scout-17b-16e-instruct': { quality: 3, contextTokens: 131_000, json: true },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { quality: 3, contextTokens: 128_000, json: false },
};

function list(value: string | undefined, fallback: string[]): string[] {
  const items = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? [...new Set(items)] : fallback;
}

function bindingTransport(env: Env): Transport {
  return { kind: 'binding', binding: env.CLOUDFLARE_AI_BINDING || 'AI' };
}

function restTransport(env: Env): Transport {
  return {
    kind: 'rest',
    accountId: env.CLOUDFLARE_ACCOUNT_ID ?? '',
    token: env.CLOUDFLARE_API_TOKEN ?? '',
    baseUrl: REST_BASE_URL,
  };
}

const REST_REQUIRES = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'];
const restEnabled = (env: Env) => Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN);
const bindingEnabled = (env: Env) => Boolean(env.CLOUDFLARE_AI_BINDING);

const DEEPGRAM_CAPABILITIES = ['segments', 'language-detect', 'diarization'];

export function sttRungs(env: Env): SttRung[] {
  const models = list(env.CLOUDFLARE_STT_MODEL, DEFAULT_STT_MODELS);
  const rung = (
    service: string,
    t: Transport,
    model: string,
    priority: number,
    requires: string[],
    enabled: boolean,
  ): SttRung => {
    const legacy = LEGACY_WHISPER.has(model);
    const deepgram = isDeepgramModel(model);
    return {
      id: `stt/${service}/${model}`,
      provider: 'cloudflare-ai-stt',
      service,
      model,
      tier: 'free',
      priority,
      quality: legacy ? 2 : deepgram ? 3 : 4,
      capabilities: deepgram
        ? DEEPGRAM_CAPABILITIES
        : legacy
          ? ['segments', 'words']
          : ['segments', 'words', 'language-detect', 'prompt'],
      requires,
      isEnabled: () => enabled,
      transcribe: (audio, opts, ctx) => transcribe(t, model, audio, opts, ctx, `${service} ${model}`),
    };
  };
  const diarize = list(env.CLOUDFLARE_DIARIZE_MODEL, DEFAULT_DIARIZE_MODELS).filter((m) => !models.includes(m));
  const binding = bindingTransport(env);
  const rest = restTransport(env);
  return [
    ...models.map((m, i) => rung(BINDING_SERVICE, binding, m, 20 + i * 10, ['CLOUDFLARE_AI_BINDING'], bindingEnabled(env))),
    ...models.map((m, i) => rung(REST_SERVICE, rest, m, 40 + i * 10, REST_REQUIRES, restEnabled(env))),
    ...diarize.map((m, i) =>
      rung(BINDING_SERVICE, binding, m, 40 + (models.length + i) * 10 - 5, ['CLOUDFLARE_AI_BINDING'], bindingEnabled(env)),
    ),
    // After every Whisper rung: nova-3 costs about 8 neurons per audio second, so it runs for
    // ordinary transcription only when the others failed, and first when diarization is required.
    ...diarize.map((m, i) => rung(REST_SERVICE, rest, m, 40 + (models.length + i) * 10, REST_REQUIRES, restEnabled(env))),
  ];
}

export function llmRungs(env: Env): LlmRung[] {
  const t = bindingTransport(env);
  const enabled = bindingEnabled(env);
  return list(env.CLOUDFLARE_BINDING_MODEL, DEFAULT_BINDING_MODELS).map((model, i) => {
    const spec = LLM_SPECS[model] ?? { quality: 3, json: false };
    const label = `${BINDING_SERVICE} ${model}`;
    const rung: StreamingLlmRung = {
      id: `llm/${BINDING_SERVICE}/${model}`,
      provider: 'cloudflare-ai-llm',
      service: BINDING_SERVICE,
      model,
      tier: 'free',
      priority: 30 + i * 10,
      quality: spec.quality,
      capabilities: spec.json ? ['json', 'stream'] : ['stream'],
      requires: ['CLOUDFLARE_AI_BINDING'],
      isEnabled: () => enabled,
      contextTokens: spec.contextTokens,
      chat: (req, ctx) => chat(t, model, spec.json, req, ctx, label),
      stream: (req, ctx): AsyncIterable<ChatStreamEvent> => streamChat(t, model, spec.json, req, ctx, label),
    };
    return rung;
  });
}

/**
 * Binding embeddings only. The REST rung embed/cloudflare/<model> belongs to
 * providers/embed (Workers AI's OpenAI-compatible route), which reads the same
 * CLOUDFLARE_EMBED_MODEL, so both lanes embed with the same model.
 */
export function embedRungs(env: Env): EmbedRung[] {
  const model = env.CLOUDFLARE_EMBED_MODEL?.trim() || DEFAULT_EMBED_MODEL;
  const known = EMBED_DIMENSIONS[model];
  const override = Number(env.CLOUDFLARE_EMBED_DIMENSIONS);
  const dimensions = known ?? (Number.isInteger(override) && override > 0 ? override : 0);
  const enabled = bindingEnabled(env);
  const t = bindingTransport(env);
  const label = `${BINDING_SERVICE} ${model}`;
  return [
    {
      id: `embed/${BINDING_SERVICE}/${model}`,
      provider: 'cloudflare-ai-embed',
      service: BINDING_SERVICE,
      model,
      tier: 'free',
      priority: 20,
      quality: 4,
      capabilities: [],
      // An unknown model needs CLOUDFLARE_EMBED_DIMENSIONS so vectors are never stored with a wrong size.
      requires: known ? ['CLOUDFLARE_AI_BINDING'] : ['CLOUDFLARE_AI_BINDING', 'CLOUDFLARE_EMBED_DIMENSIONS'],
      isEnabled: () => enabled && dimensions > 0,
      dimensions,
      embed: (texts, ctx) => embedTexts(t, model, texts, ctx, label),
    },
  ];
}

const runtimes: ('node' | 'workers' | 'browser')[] = ['node', 'workers', 'browser'];

export const sttProvider: SttProvider = defineProvider({
  id: 'cloudflare-ai-stt',
  kind: 'stt',
  name: 'Cloudflare Workers AI speech-to-text',
  runtimes,
  rungs: sttRungs,
});

export const llmProvider: LlmProvider = defineProvider({
  id: 'cloudflare-ai-llm',
  kind: 'llm',
  name: 'Cloudflare Workers AI chat (binding)',
  runtimes,
  rungs: llmRungs,
});

export const embedProvider: EmbedProvider = defineProvider({
  id: 'cloudflare-ai-embed',
  kind: 'embed',
  name: 'Cloudflare Workers AI embeddings',
  runtimes,
  rungs: embedRungs,
});

export default [sttProvider, llmProvider, embedProvider];
