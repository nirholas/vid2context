/**
 * Local OCR with tesseract.js (WebAssembly). Runs in Node and the browser,
 * never on Workers (the package's workers entry leaves this rung out).
 * Nothing leaves the machine: the frame is read in-process.
 *
 * tesseract.js is imported lazily on the first frame, so loading the provider
 * registry stays cheap. One worker per language set is kept warm between
 * frames and terminated after IDLE_MS without work, or by terminateTesseract().
 *
 * Only confident lines are kept (TESSERACT_MIN_CONFIDENCE, default 60, per
 * line), lines that are mostly symbols or have no word of 3 or more letters
 * or digits are dropped, and a frame with fewer than
 * MIN_TEXT_CHARS letters and digits in total yields no note: photos and faces
 * produce scattered low-confidence garbage that this filters out.
 */
import { type Ctx, type Env, Vid2ContextError, type VisualNote, type VisualRung } from '@vid2context/core';
import type { Frame } from './vision.ts';

/**
 * Prepares language data and returns tesseract.js worker options (langPath,
 * cachePath, cacheMethod). Language codes are always passed as strings:
 * tesseract.js 7 joins the `data` field instead of `code` when initializing
 * with `{ code, data }` objects, so that form cannot be used.
 */
export type TesseractLangSource = (langs: string[], ctx: Ctx) => Promise<{ options: Record<string, unknown> }>;

/** Default source: language codes fetched by tesseract.js (from TESSERACT_LANG_PATH when set, else its CDN). */
export const cdnLangSource: TesseractLangSource = async (_langs, ctx) => ({
  options: ctx.env.TESSERACT_LANG_PATH ? { langPath: ctx.env.TESSERACT_LANG_PATH } : {},
});

export const DEFAULT_MIN_CONFIDENCE = 60;
export const MIN_TEXT_CHARS = 12;
const IDLE_MS = 15_000;

export function tesseractLangs(env: Env): string[] {
  const langs = (env.TESSERACT_LANGS || 'eng')
    .split(/[\s,+]+/)
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z_]{2,16}$/.test(s));
  return langs.length > 0 ? [...new Set(langs)] : ['eng'];
}

export function tesseractEnabled(env: Env): boolean {
  const v = (env.TESSERACT_ENABLED ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(v);
}

function minConfidence(env: Env): number {
  const n = Number(env.TESSERACT_MIN_CONFIDENCE);
  return env.TESSERACT_MIN_CONFIDENCE && Number.isFinite(n) && n >= 0 && n <= 100 ? n : DEFAULT_MIN_CONFIDENCE;
}

interface OcrLine {
  text: string;
  confidence: number;
}
interface OcrBlock {
  paragraphs: { lines: OcrLine[] }[];
}

function alnumCount(s: string): number {
  return (s.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

/** Keep confident lines that are mostly letters and digits and hold at least one 3-character word; paragraphs are separated by a blank line. */
export function textFromBlocks(blocks: OcrBlock[] | null | undefined, minConf = DEFAULT_MIN_CONFIDENCE): string {
  const paragraphs: string[] = [];
  for (const block of blocks ?? []) {
    for (const para of block.paragraphs) {
      const lines = para.lines
        .filter((l) => {
          const t = l.text.trim();
          const visible = t.replace(/\s+/g, '').length;
          const alnum = alnumCount(t);
          const hasWord = /[\p{L}\p{N}]{3,}/u.test(t);
          return l.confidence >= minConf && hasWord && alnum / Math.max(1, visible) >= 0.5;
        })
        .map((l) => l.text.trim());
      if (lines.length > 0) paragraphs.push(lines.join('\n'));
    }
  }
  return paragraphs.join('\n\n');
}

// ---------------------------------------------------------------- worker pool

interface TessWorker {
  recognize(
    image: unknown,
    options?: Record<string, unknown>,
    output?: Record<string, boolean>,
  ): Promise<{ data: { blocks: OcrBlock[] | null } }>;
  terminate(): Promise<unknown>;
}
interface TessModule {
  createWorker(langs: string[], oem: number, options: Record<string, unknown>): Promise<TessWorker>;
}

interface PoolEntry {
  worker: Promise<TessWorker>;
  timer?: ReturnType<typeof setTimeout>;
}
const pool = new Map<string, PoolEntry>();

/** Longest one frame may take. Most need a second or two; a dense one can jam the engine for good. */
const READ_MS = 30_000;
/** Longest a worker may take to start, including a language download. */
const START_MS = 5 * 60_000;

/**
 * Reject when `work` takes longer than `ms`. A tesseract.js worker that dies
 * never settles its calls, so without a limit the run would hang, or Node
 * would exit in the middle of it because nothing is left to wait for.
 */
function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      // Not the 'timeout' code: that would rest the whole rung for a minute over one bad frame.
      () => reject(new Vid2ContextError('upstream', `${what} did not finish within ${Math.round(ms / 1000)} s.`)),
      ms,
    );
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function loadTesseract(): Promise<TessModule> {
  const mod = (await import('tesseract.js')) as unknown as TessModule & { default?: TessModule };
  return mod.default?.createWorker ? mod.default : mod;
}

function scheduleIdle(key: string, entry: PoolEntry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (pool.get(key) === entry) pool.delete(key);
    void entry.worker.then((w) => w.terminate()).catch(() => {});
  }, IDLE_MS);
  // Do not keep a Node process alive just for the idle timer.
  (entry.timer as { unref?: () => void }).unref?.();
}

function getWorker(langs: string[], source: TesseractLangSource, ctx: Ctx): PoolEntry {
  const key = langs.join('+');
  const hit = pool.get(key);
  if (hit) return hit;
  const entry: PoolEntry = {
    worker: (async () => {
      const T = await loadTesseract();
      const { options } = await source(langs, ctx);
      // OEM 1 = LSTM only, the model the 4.0.0_best_int traineddata is built for.
      return T.createWorker(langs, 1, {
        ...options,
        errorHandler: (e: unknown) => ctx.log.debug('tesseract worker error', { error: String(e) }),
      });
    })(),
  };
  entry.worker.catch(() => {
    if (pool.get(key) === entry) pool.delete(key);
  });
  pool.set(key, entry);
  return entry;
}

let users = 0;

/**
 * Run `work` with the warm workers kept until every caller is done with them,
 * then stop them so Node can exit. Stopping them after each run would pull a
 * worker out from under another request that is still reading frames.
 */
export async function usingTesseract<T>(work: () => Promise<T>): Promise<T> {
  users++;
  try {
    return await work();
  } finally {
    users--;
    if (users === 0) await terminateTesseract();
  }
}

/** Terminate every warm tesseract worker, in use or not. */
export async function terminateTesseract(): Promise<void> {
  const entries = [...pool.values()];
  pool.clear();
  await Promise.all(
    entries.map(async (e) => {
      if (e.timer) clearTimeout(e.timer);
      try {
        await (await e.worker).terminate();
      } catch {
        // a worker that failed to start has nothing to terminate
      }
    }),
  );
}

export async function readWithTesseract(
  langs: string[],
  source: TesseractLangSource,
  rungId: string,
  frame: Frame,
  ctx: Ctx,
): Promise<VisualNote[]> {
  if (ctx.runtime === 'workers') {
    throw new Vid2ContextError('no-provider', 'tesseract.js does not run on Cloudflare Workers.', {
      hint: 'Use a vision rung (Gemini or keyless OVH) on Workers, or run OCR in Node or the browser.',
    });
  }
  const entry = getWorker(langs, source, ctx);
  let worker: TessWorker;
  try {
    worker = await within(entry.worker, START_MS, 'Starting tesseract.js');
  } catch (err) {
    if (pool.get(langs.join('+')) === entry) pool.delete(langs.join('+'));
    throw new Vid2ContextError('unavailable', `tesseract.js could not start for ${langs.join('+')}: ${String(err)}`, {
      hint: 'Check TESSERACT_LANGS (tesseract language codes such as eng, deu, ces) and the network for the first download, or set TESSERACT_LANG_PATH.',
      cause: err,
    });
  }
  const image =
    ctx.runtime === 'browser' ? new Blob([frame.data as Uint8Array<ArrayBuffer>], { type: frame.mimeType }) : frame.data;
  try {
    const { data } = await within(worker.recognize(image, {}, { blocks: true, text: false }), READ_MS, 'Reading a frame');
    const text = textFromBlocks(data.blocks, minConfidence(ctx.env));
    if (alnumCount(text) < MIN_TEXT_CHARS) return [];
    return [{ atSec: frame.atSec, kind: 'ocr', text, producer: rungId }];
  } catch (err) {
    // The worker may be dead: the next frame gets a new one.
    if (pool.get(langs.join('+')) === entry) pool.delete(langs.join('+'));
    void worker.terminate().catch(() => {});
    throw err;
  } finally {
    if (pool.get(langs.join('+')) === entry) scheduleIdle(langs.join('+'), entry);
  }
}

export function tesseractRungs(env: Env, source: TesseractLangSource, providerId: string): VisualRung[] {
  const langs = tesseractLangs(env);
  const id = `visual/tesseract/${langs.join('+')}`;
  const enabled = tesseractEnabled(env);
  return [
    {
      id,
      provider: providerId,
      service: 'tesseract',
      model: langs.join('+'),
      tier: 'local',
      // After a configured local vision model (priority 10): when someone sets OLLAMA_VISION_MODEL they want it used.
      priority: 20,
      quality: 2,
      capabilities: ['ocr'],
      requires: [],
      isEnabled: () => enabled,
      read: (frame, ctx) => readWithTesseract(langs, source, id, frame, ctx),
    },
  ];
}
