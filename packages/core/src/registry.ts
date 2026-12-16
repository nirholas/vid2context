import type { AudioSplitter } from './audio-split.ts';
import { isRungEnabled, keylessAllowed } from './chain.ts';
import { Vid2ContextError } from './errors.ts';
import type {
  CaptionsProvider,
  EmbedRung,
  LlmRung,
  Provider,
  ProviderKind,
  SourceProvider,
  StorageProvider,
  SttRung,
  VideoRung,
  VisualRung,
} from './provider.ts';
import type { Ctx, Env, Runtime, VideoRef } from './types.ts';
import type { VideoOpener } from './watch.ts';

export interface ProviderHealth {
  id: string;
  kind: ProviderKind;
  name: string;
  rungs?: { id: string; service: string; model: string; tier: string; enabled: boolean; requires: string[] }[];
  enabled?: boolean;
  /** Env vars a non-rung provider needs (captions providers that declare them). */
  requires?: string[];
}

/** Holds the providers available in one runtime. Built from @vid2context/registry. */
export class Registry {
  readonly providers: Provider[];
  /**
   * Audio splitters this runtime adds for long audio, tried after the caller's and the built-in MP3 and WAV ones.
   * The Node registry adds the ffmpeg splitter here, which cuts any container (m4a from X, opus, webm).
   */
  readonly splitters: AudioSplitter[];

  /** Opens a video on this machine for models and the frame reader (the Node registry sets it). */
  readonly openVideo?: VideoOpener;

  constructor(providers: Provider[], runtime: Runtime, opts: { splitters?: AudioSplitter[]; openVideo?: VideoOpener } = {}) {
    this.splitters = opts.splitters ?? [];
    this.openVideo = opts.openVideo;
    const seen = new Set<string>();
    this.providers = providers.filter((p) => {
      if (!p.runtimes.includes(runtime)) return false;
      if (seen.has(p.id)) throw new Error(`duplicate provider id: ${p.id}`);
      seen.add(p.id);
      return true;
    });
  }

  private ofKind<K extends ProviderKind>(kind: K): Extract<Provider, { kind: K }>[] {
    return this.providers.filter((p): p is Extract<Provider, { kind: K }> => p.kind === kind);
  }

  sources(): SourceProvider[] {
    return this.ofKind('source');
  }
  /**
   * Captions providers in run order: `order` (default 0), then registry order.
   * Given env, providers whose `isEnabled(env)` is false are left out.
   */
  captions(env?: Env): CaptionsProvider[] {
    return this.ofKind('captions')
      .filter((p) => !env || !p.isEnabled || p.isEnabled(env))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }
  sttRungs(env: Env): SttRung[] {
    return this.ofKind('stt').flatMap((p) => p.rungs(env));
  }
  llmRungs(env: Env): LlmRung[] {
    return this.ofKind('llm').flatMap((p) => p.rungs(env));
  }
  embedRungs(env: Env): EmbedRung[] {
    return this.ofKind('embed').flatMap((p) => p.rungs(env));
  }
  videoRungs(env: Env): VideoRung[] {
    return this.ofKind('video').flatMap((p) => p.rungs(env));
  }
  visualRungs(env: Env): VisualRung[] {
    return this.ofKind('visual').flatMap((p) => p.rungs(env));
  }
  storages(): StorageProvider[] {
    return this.ofKind('storage');
  }

  /**
   * First source provider that understands the input. Platform-specific
   * sources are tried before catch-all ones. `list` is set when the input is a
   * video that also names a list it sits in (see `SourceProvider.matchList`).
   */
  resolve(input: string): { source: SourceProvider; ref: VideoRef; list?: VideoRef } {
    const trimmed = input.trim();
    const sources = [...this.sources()].sort((a, b) => Number(a.catchAll ?? false) - Number(b.catchAll ?? false));
    for (const source of sources) {
      const ref = source.match(trimmed);
      if (!ref) continue;
      const list = ref.kind === 'video' ? source.matchList?.(trimmed) : null;
      return list ? { source, ref, list } : { source, ref };
    }
    throw new Vid2ContextError('unsupported-input', `No source understands "${trimmed.slice(0, 200)}".`, {
      hint: 'Pass a video URL (YouTube, or any site yt-dlp supports when that provider is installed), a podcast feed, or a local media file path.',
    });
  }

  /** The enabled storage backend with the lowest priority, if any. */
  async openStorage(ctx: Ctx): Promise<import('./storage.ts').Storage | null> {
    const enabled = this.storages()
      .filter((s) => s.isEnabled(ctx.env))
      .sort((a, b) => a.priority - b.priority);
    const first = enabled[0];
    return first ? first.create(ctx) : null;
  }

  health(env: Env): ProviderHealth[] {
    return this.providers.map((p) => {
      if ('rungs' in p) {
        return {
          id: p.id,
          kind: p.kind,
          name: p.name,
          rungs: p.rungs(env).map((r) => ({
            id: r.id,
            service: r.service,
            model: r.model,
            tier: r.tier,
            enabled: isRungEnabled(r, env) && (r.tier !== 'keyless' || keylessAllowed(env)),
            requires: r.requires,
          })),
        };
      }
      if (p.kind === 'storage') return { id: p.id, kind: p.kind, name: p.name, enabled: p.isEnabled(env) };
      if (p.kind === 'captions' && p.isEnabled) {
        return {
          id: p.id,
          kind: p.kind,
          name: p.name,
          enabled: p.isEnabled(env),
          ...(p.requires && p.requires.length > 0 ? { requires: p.requires } : {}),
        };
      }
      return { id: p.id, kind: p.kind, name: p.name, enabled: true };
    });
  }
}
