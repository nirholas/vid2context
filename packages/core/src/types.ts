import type { Telemetry } from './telemetry/types.ts';

/**
 * Shared data model for vid2context. Every provider, surface and storage
 * backend speaks these types. Changing a field here is a contract change:
 * update docs/contracts/ and every consumer in the same commit.
 */

/** Where code is running. Providers declare which runtimes they support. */
export type Runtime = 'node' | 'workers' | 'browser';

/** A string-keyed environment: process.env on Node, bindings on Workers, user settings in the browser. */
export type Env = Record<string, string | undefined>;

/** What kind of thing an input points at. */
export type RefKind = 'video' | 'playlist' | 'channel' | 'feed' | 'page';

/** A resolved, canonical pointer to a piece of media or a list of media. */
export interface VideoRef {
  /** The raw input the user gave (URL, path, id). */
  input: string;
  /** Platform slug: 'youtube', 'vimeo', 'file', 'podcast', 'web', ... */
  platform: string;
  kind: RefKind;
  /** Stable, globally unique id: `${platform}:${nativeId}`. Used as the cache and storage key. */
  id: string;
  /** The platform's own id (YouTube video id, file hash, episode guid). */
  nativeId: string;
  /** Canonical URL when one exists. */
  url?: string;
  /**
   * Listing hints: the title and length a playlist, channel or feed page
   * showed for this video, so a list can be displayed before anything is
   * fetched. Optional, never part of the id, and VideoMetadata is the
   * authority once the video is loaded.
   */
  title?: string;
  durationSec?: number;
}

export interface Chapter {
  title: string;
  startSec: number;
  endSec?: number;
}

export interface VideoMetadata {
  ref: VideoRef;
  title: string;
  channel?: { name: string; id?: string; url?: string };
  description?: string;
  durationSec?: number;
  /** ISO 8601. */
  publishedAt?: string;
  thumbnailUrl?: string;
  /** BCP-47 language of the spoken audio when known. */
  language?: string;
  tags?: string[];
  chapters: Chapter[];
  isLive?: boolean;
  /** Provider-specific extras that do not deserve a first-class field. */
  extra?: Record<string, unknown>;
}

/** One timed piece of transcript text. */
export interface Segment {
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
  /** 0..1 when the producer reports it. */
  confidence?: number;
}

/**
 * How a transcript was produced, from most to least trustworthy:
 * creator-captions (uploaded by the creator), auto-captions (platform ASR),
 * stt (our speech-to-text), video-model (a multimodal model watched the video),
 * native-transcript (a transcript the platform publishes, e.g. podcast:transcript),
 * imported (pasted, uploaded or read by the browser extension; not verified).
 */
export type TranscriptOrigin = 'creator-captions' | 'auto-captions' | 'native-transcript' | 'stt' | 'video-model' | 'imported';

export interface Transcript {
  ref: VideoRef;
  /** BCP-47 language of the text. */
  language: string;
  origin: TranscriptOrigin;
  /** Id of the provider or rung that produced it. */
  producer: string;
  model?: string;
  /** True when the text was machine-translated from another language. */
  translated?: boolean;
  segments: Segment[];
  /** A second speech model's reading of the same audio, when one was asked (see cross-check.ts). */
  check?: TranscriptCheck;
  /** ISO 8601. */
  createdAt: string;
}

/** A transcript line that a second speech model heard differently. */
export interface DoubtfulLine {
  startSec: number;
  endSec: number;
  /** The line as it stands in the transcript. */
  text: string;
  /** What the second model heard there; empty when it heard nothing. */
  heard: string;
}

/**
 * A speech-to-text transcript compared with a second model of a different
 * design. A disagreement means the words are doubtful, not that either model is right.
 */
export interface TranscriptCheck {
  /** Rung that gave the second reading. */
  producer: string;
  model: string;
  /** Share of the words (characters in Chinese, Japanese, Korean and Thai) that match, 0..1. */
  agreement: number;
  doubtful: DoubtfulLine[];
}

/**
 * What a note is about.
 * Read off the picture: slide, code, chart, ocr (any other text).
 * Seen: description (what the picture shows), action (what happens, who does what).
 * Heard: sound (music, effects, applause, silence).
 * Felt: mood (tone of voice, emotion, energy, tension).
 */
export const NOTE_KINDS = ['ocr', 'description', 'slide', 'code', 'chart', 'action', 'sound', 'mood'] as const;

/** Something a viewer notices at a moment in the video that the words alone do not say. */
export interface VisualNote {
  atSec: number;
  kind: (typeof NOTE_KINDS)[number];
  text: string;
  producer: string;
}

export interface Comment {
  id: string;
  author: string;
  text: string;
  likes?: number;
  /** ISO 8601 when known. */
  publishedAt?: string;
  isCreator?: boolean;
  isPinned?: boolean;
  replies?: Comment[];
}

/** Everything vid2context knows about one video. This is what agents receive. */
export interface VideoContext {
  metadata: VideoMetadata;
  transcript: Transcript;
  visual?: VisualNote[];
  comments?: Comment[];
  /** How the transcript was obtained: every provider/rung tried, in order. */
  attempts: Attempt[];
}

/** Audio handed to a speech-to-text rung. */
export type AudioInput =
  | {
      kind: 'bytes';
      data: Uint8Array;
      mimeType: string;
      filename: string;
      durationSec?: number;
    }
  | {
      kind: 'url';
      url: string;
      mimeType?: string;
      durationSec?: number;
    };

/**
 * Cost tier, in default preference order:
 * local    runs on this machine; free and private.
 * free     hosted free tier that needs your own key (Groq, Gemini AI Studio, Cerebras, ...).
 * keyless  hosted and free with no key at all (zero-config safety net).
 * paid     costs money per call.
 */
export type Tier = 'local' | 'free' | 'keyless' | 'paid';

/**
 * How to order rungs.
 * free        local, then free, then keyless, then paid (default).
 * local-only  only local rungs; nothing leaves the machine.
 * quality     highest quality score first, tier as tie-breaker.
 */
export type Policy = 'free' | 'local-only' | 'quality';

export interface Attempt {
  /** Rung or provider id. */
  id: string;
  stage: 'resolve' | 'metadata' | 'captions' | 'audio' | 'stt' | 'video' | 'llm' | 'embed' | 'visual';
  outcome: 'ok' | 'skipped' | 'empty' | 'error';
  /** Short machine-readable reason: 'no-key', 'cooldown', 'rate-limited', 'too-large', 'http-500', ... */
  reason?: string;
  detail?: string;
  ms?: number;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

/** Passed to every provider call. Never reach for globals (process.env, fetch) directly: use this. */
export interface Ctx {
  env: Env;
  runtime: Runtime;
  fetch: typeof fetch;
  log: Logger;
  signal?: AbortSignal;
  /** Platform objects such as Cloudflare bindings (AI, D1, R2, KV). Providers must treat them as optional. */
  bindings?: Record<string, unknown>;
  /** Optional tracing, metrics and usage ledger. Absent means no instrumentation at all (docs/observability.md). */
  telemetry?: Telemetry;
}
