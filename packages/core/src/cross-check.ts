/**
 * A second opinion on speech-to-text.
 *
 * A speech model's own confidence does not show when it misheard: on a noisy
 * 14 s Mandarin clip, Whisper large-v3-turbo gave invented words an average
 * log probability of -0.22 (about 80 percent sure), better than it gives some
 * clear speech. What does show it is a second model of a different design
 * hearing something else: two unrelated models rarely make the same mistake.
 *
 * So short audio is transcribed once more by a rung from another model family,
 * and the lines where the two differ are listed in `Transcript.check`. The
 * transcript itself is never changed: a disagreement says that the words are
 * doubtful, not which model is right.
 */
import { attemptsOf, rankRungs, runChain } from './chain.ts';
import { Vid2ContextError } from './errors.ts';
import type { ChainOptions, SttOptions, SttRung } from './provider.ts';
import type { Attempt, AudioInput, Ctx, DoubtfulLine, Env, Segment, Transcript, TranscriptCheck } from './types.ts';

/** Audio up to this long is checked by default. nova-3 on Workers AI costs about 8 neurons a second, so 2 minutes is a tenth of a free day. */
export const DEFAULT_CHECK_MAX_SEC = 120;
/** The check is an extra: one rung never holds the transcript back longer than this. */
const CHECK_TIMEOUT_MS = 45_000;
/** A line is doubtful when less than this share of it matches. */
const LINE_AGREEMENT = 0.9;
/** Marks the check's entries in `attempts`, so they are not taken for the rung that wrote the transcript. */
export const CROSS_CHECK = 'cross-check';

/** VID2CONTEXT_STT_CHECK_MAX_SEC: the longest audio to check, in seconds. 0 turns the check off. */
export function checkMaxSec(env: Env): number {
  const raw = env.VID2CONTEXT_STT_CHECK_MAX_SEC?.trim();
  if (!raw) return DEFAULT_CHECK_MAX_SEC;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_CHECK_MAX_SEC;
}

/**
 * Which models share their mistakes. Every Whisper (any size, host or
 * distillation) is one family, so one Whisper never vouches for another.
 */
export function speechFamily(model: string): string {
  const m = model.toLowerCase();
  if (m.includes('whisper')) return 'whisper';
  if (m.includes('deepgram') || /(^|\/)nova-\d/.test(m)) return 'deepgram';
  if (m.includes('voxtral')) return 'voxtral';
  return m.split('/').pop() ?? m;
}

/** Scripts compared character by character: no spaces between words, or (Korean) spacing that varies by writer. */
const CHAR_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const CHAR_SPLIT = new RegExp(`(${CHAR_SCRIPT.source})`, 'u');
const TOKEN = new RegExp(`[${'零〇一二两兩三四五六七八九十百千'}]+|${CHAR_SCRIPT.source}|[\\p{L}\\p{N}\\p{M}']+`, 'gu');

const HAN_DIGITS = '零一二三四五六七八九';
const HAN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
const HAN_NUMBER = /^[零〇一二两兩三四五六七八九十百千]+$/u;
const NUMBER_WORDS = 'zero one two three four five six seven eight nine ten eleven twelve'.split(' ');

/** Numbers as digits, so "九点" matches "9点" and "nine" matches "9": models differ in how they write them, not in what they heard. */
function numeral(key: string): string {
  const word = NUMBER_WORDS.indexOf(key);
  if (word >= 0) return String(word);
  if (!HAN_NUMBER.test(key)) return key;
  const digit = (c: string) => HAN_DIGITS.indexOf(c.replace('〇', '零').replace(/[两兩]/, '二'));
  // Digits read out one by one: 二零二六.
  if (!/[十百千]/.test(key)) return [...key].map(digit).join('');
  let sum = 0;
  let n = 0;
  for (const c of key) {
    const unit = HAN_UNITS[c];
    if (unit) {
      sum += (n || 1) * unit;
      n = 0;
    } else n = digit(c);
  }
  return String(sum + n);
}

interface Token {
  key: string;
  /** One character of a script from CHAR_SCRIPT, not a whole word. */
  char: boolean;
  line: number;
  /** Where the token sits in its line's text. */
  from: number;
  to: number;
}

type Lines = readonly Pick<Segment, 'text'>[];

const lineText = (lines: Lines, i: number): string => lines[i]?.text.normalize('NFC') ?? '';

function tokenize(lines: Lines): Token[] {
  const out: Token[] = [];
  lines.forEach((_, line) => {
    for (const m of lineText(lines, line).matchAll(TOKEN)) {
      let from = m.index;
      // "AI模型" is one run of letters: split the characters off it. A Chinese number stays whole.
      for (const part of HAN_NUMBER.test(m[0]) ? [m[0]] : m[0].split(CHAR_SPLIT)) {
        const key = numeral(part.normalize('NFKC').toLowerCase().replace(/'/g, ''));
        if (key) out.push({ key, char: CHAR_SCRIPT.test(part), line, from, to: from + part.length });
        from += part.length;
      }
    }
  });
  return out;
}

/** Frequent characters that are written differently in the two Chinese scripts. */
const TRADITIONAL = /[這們個來說時會為國對過還沒麼後開關學見長門問間點電話車東馬給讓從當現發經樣實]/gu;
const SIMPLIFIED = /[这们个来说时会为国对过还没么后开关学见长门问间点电话车东马给让从当现发经样实]/gu;

/** 'hant', 'hans', or undefined when the text gives no clear answer. */
function chineseScript(text: string): 'hant' | 'hans' | undefined {
  const t = text.match(TRADITIONAL)?.length ?? 0;
  const s = text.match(SIMPLIFIED)?.length ?? 0;
  if (t > s * 2) return 'hant';
  return s > t * 2 ? 'hans' : undefined;
}

/** Edit-distance alignment: for each token of `a`, the index in `b` it lines up with (or -1), and whether they are equal. */
function align(a: Token[], b: Token[]): { at: Int32Array; same: Uint8Array } {
  const w = b.length + 1;
  const cost = new Uint32Array((a.length + 1) * w);
  for (let j = 0; j < w; j++) cost[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cost[i * w] = i;
    for (let j = 1; j < w; j++) {
      const sub = (cost[(i - 1) * w + j - 1] as number) + (a[i - 1]?.key === b[j - 1]?.key ? 0 : 1);
      cost[i * w + j] = Math.min(sub, (cost[(i - 1) * w + j] as number) + 1, (cost[i * w + j - 1] as number) + 1);
    }
  }
  const at = new Int32Array(a.length).fill(-1);
  const same = new Uint8Array(a.length);
  let i = a.length;
  let j = b.length;
  while (i > 0 && j > 0) {
    const here = cost[i * w + j] as number;
    const equal = a[i - 1]?.key === b[j - 1]?.key;
    if (here === (cost[(i - 1) * w + j - 1] as number) + (equal ? 0 : 1)) {
      at[i - 1] = j - 1;
      same[i - 1] = equal ? 1 : 0;
      i--;
      j--;
    } else if (here === (cost[(i - 1) * w + j] as number) + 1) i--;
    else j--;
  }
  return { at, same };
}

/** The stretch of `lines` from token `first` to token `last`, as written. */
function surface(lines: Lines, first: Token, last: Token): string {
  if (first.line === last.line) return lineText(lines, first.line).slice(first.from, last.to);
  const parts = [lineText(lines, first.line).slice(first.from)];
  for (let l = first.line + 1; l < last.line; l++) parts.push(lineText(lines, l));
  parts.push(lineText(lines, last.line).slice(0, last.to));
  return parts.map((p) => p.trim()).join(' ');
}

/**
 * Compare a transcript with another model's reading of the same audio.
 * Case, punctuation, line breaks and how numbers are written do not count. Returns undefined when the
 * two cannot be compared: one is empty, or one is in Traditional and the other
 * in Simplified Chinese characters, where the same words look different.
 */
export function compareTranscripts(
  segments: readonly Segment[],
  other: Lines,
): { agreement: number; doubtful: DoubtfulLine[] } | undefined {
  const a = tokenize(segments);
  const b = tokenize(other);
  if (a.length === 0 || b.length === 0) return undefined;
  const [mine, theirs] = [segments, other].map((s) => chineseScript(s.map((x) => x.text).join('')));
  if (mine && theirs && mine !== theirs) return undefined;

  const { at, same } = align(a, b);
  const doubtful: DoubtfulLine[] = [];
  let matched = 0;
  // Every token of `b` belongs to one line of `a`: a line runs from the end of the line before it to its own last aligned token.
  let nextB = 0;
  for (let i = 0; i < a.length; ) {
    const line = a[i]?.line as number;
    let end = i;
    let hits = 0;
    let lastB = nextB - 1;
    let chars = 0;
    for (; end < a.length && a[end]?.line === line; end++) {
      hits += same[end] as number;
      lastB = Math.max(lastB, at[end] as number);
      if (a[end]?.char) chars++;
    }
    if (end === a.length) lastB = b.length - 1;
    const size = end - i;
    const heard = lastB - nextB + 1;
    const total = Math.max(size, heard);
    matched += hits;
    // One differing character is often a homophone with the same meaning; one differing word is not.
    const minEdits = chars * 2 > size ? 2 : 1;
    if (hits / total < LINE_AGREEMENT && total - hits >= minEdits) {
      const seg = segments[line] as Segment;
      doubtful.push({
        startSec: seg.startSec,
        endSec: seg.endSec,
        text: seg.text,
        heard: heard > 0 ? surface(other, b[nextB] as Token, b[lastB] as Token) : '',
      });
    }
    nextB = lastB + 1;
    i = end;
  }
  return { agreement: Math.round((matched / Math.max(a.length, b.length)) * 100) / 100, doubtful };
}

/**
 * Transcribe `audio` again with a rung from another model family and compare.
 * Never a paid rung, and only those the chain options allow. A failed check
 * does not throw: the transcript stands on its own, with the reason in `attempts`.
 */
export async function crossCheck(
  rungs: SttRung[],
  audio: AudioInput,
  durationSec: number | undefined,
  transcript: Transcript,
  opts: { stt?: SttOptions; chain?: ChainOptions },
  ctx: Ctx,
): Promise<{ check?: TranscriptCheck; attempts: Attempt[] }> {
  const none = { attempts: [] };
  const max = checkMaxSec(ctx.env);
  if (opts.stt?.check === false || max === 0 || durationSec === undefined || durationSec > max) return none;
  if (transcript.segments.length === 0) return none;
  const family = speechFamily(transcript.model ?? transcript.producer);
  const others = rungs.filter(
    (r) =>
      r.tier !== 'paid' &&
      speechFamily(r.model) !== family &&
      (r.maxDurationSec === undefined || durationSec <= r.maxDurationSec),
  );
  const chain: ChainOptions = { ...opts.chain, maxAttempts: 2, rungTimeoutMs: CHECK_TIMEOUT_MS };
  if (rankRungs(others, chain, ctx.env).length === 0) return none;

  const mark = (list: Attempt[]): Attempt[] =>
    list.map((a) =>
      a.outcome === 'ok' ? { ...a, reason: CROSS_CHECK } : { ...a, detail: [CROSS_CHECK, a.detail].filter(Boolean).join(': ') },
    );
  // The language the first model heard, so both are asked for the same one.
  const language = transcript.language === 'und' ? opts.stt?.language : transcript.language;
  try {
    const res = await runChain(
      'stt',
      others,
      async (r) => {
        const out = await r.transcribe(audio, { language }, ctx);
        if (!out.segments.some((s) => s.text.trim())) throw new Vid2ContextError('upstream', `${r.id} returned no text.`);
        return out;
      },
      chain,
      ctx,
    );
    const attempts = mark(res.attempts);
    const cmp = compareTranscripts(transcript.segments, res.value.segments);
    const last = attempts.at(-1) as Attempt;
    if (!cmp) {
      last.detail = 'the two readings cannot be compared (no words, or different Chinese scripts)';
      return { attempts };
    }
    const n = cmp.doubtful.length;
    last.detail = `${Math.round(cmp.agreement * 100)}% of the words match, ${n} doubtful ${n === 1 ? 'line' : 'lines'}`;
    return { check: { producer: res.rung.id, model: res.value.model, ...cmp }, attempts };
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    return { attempts: mark(attemptsOf(err)) };
  }
}
