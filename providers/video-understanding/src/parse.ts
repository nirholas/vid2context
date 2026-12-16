/** Turn a model's answer into notes and segments, trusting nothing: times are checked, unknown kinds mapped, junk dropped. */
import { NOTE_KINDS, type Segment, Vid2ContextError, type VisualNote } from '@vid2context/core';

export interface Watched {
  notes: VisualNote[];
  segments: Segment[];
  language?: string;
}

/** The stretch of the original video an answer is about. */
export interface Window {
  startSec: number;
  endSec: number;
}

/** "1:05", "01:02:03", "75", 75 or "75.5s" as seconds. Undefined when it is not a time. */
export function parseTime(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const s = v.trim().replace(/^\[|\]$/g, '');
  const plain = /^(\d+(?:\.\d+)?)\s*s?$/.exec(s);
  if (plain) return Number(plain[1]);
  if (!/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) return undefined;
  return s.split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
}

/** The JSON object in an answer, tolerating reasoning blocks, code fences and text around it. */
export function parseAnswer(text: string): Record<string, unknown> | null {
  const clean = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const from = clean.indexOf('{');
  const to = clean.lastIndexOf('}');
  if (from === -1 || to <= from) return null;
  try {
    const v: unknown = JSON.parse(clean.slice(from, to + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const KINDS = new Set<string>(NOTE_KINDS);
/** A model may round the last moment up a little. Anything further out is made up. */
const SLACK_SEC = 2;

interface Timed {
  at: number;
  text: string;
  raw: Record<string, unknown>;
}

function timed(list: unknown): Timed[] {
  if (!Array.isArray(list)) return [];
  const out: Timed[] = [];
  for (const raw of list as Record<string, unknown>[]) {
    const at = parseTime(raw?.at);
    const text = typeof raw?.text === 'string' ? raw.text.trim() : '';
    if (at !== undefined && text) out.push({ at, text, raw });
  }
  return out;
}

/**
 * Times count from the start of the clip, but a model shown a stretch of a
 * longer video may answer in the original's time. Windows are equally long, so
 * for every window after the first the two ranges do not overlap and the
 * answer's own times show which it used.
 */
export function offsetFor(times: number[], w: Window): number {
  if (w.startSec === 0 || times.length === 0) return w.startSec;
  const length = w.endSec - w.startSec;
  const relative = times.filter((t) => t <= length + SLACK_SEC).length;
  const absolute = times.filter((t) => t >= w.startSec - SLACK_SEC && t <= w.endSec + SLACK_SEC).length;
  return absolute > relative ? 0 : w.startSec;
}

export function readAnswer(text: string, w: Window, o: { producer: string; label: string; hears: boolean }): Watched {
  const obj = parseAnswer(text);
  if (!obj) {
    throw new Vid2ContextError('upstream', `${o.label}: the answer was not a JSON object: ${text.trim().slice(0, 120)}`);
  }
  const rawNotes = timed(obj.notes);
  const rawLines = timed(obj.transcript);
  const offset = offsetFor(
    [...rawNotes, ...rawLines].map((n) => n.at),
    w,
  );
  const place = (list: Timed[]) =>
    list
      .map((n) => ({ ...n, at: n.at + offset }))
      .filter((n) => n.at >= w.startSec - SLACK_SEC && n.at <= w.endSec + SLACK_SEC)
      .map((n) => ({ ...n, at: Math.min(Math.max(n.at, w.startSec), w.endSec) }))
      .sort((a, b) => a.at - b.at);

  const notes: VisualNote[] = [];
  for (const n of place(rawNotes)) {
    const said = String(n.raw.kind ?? '').toLowerCase();
    const kind = (KINDS.has(said) ? said : 'description') as VisualNote['kind'];
    // A model without the sound has nothing to report here, whatever it says.
    if (kind === 'sound' && !o.hears) continue;
    const prev = notes.at(-1);
    if (prev && prev.kind === kind && prev.text === n.text) continue;
    notes.push({ atSec: n.at, kind, text: n.text, producer: o.producer });
  }

  const lines = o.hears ? place(rawLines) : [];
  const segments = lines.map((n, i): Segment => {
    // Lines carry a start only: one ends where the next begins, and no later than its words would take to say.
    const spoken = n.at + Math.max(1, n.text.split(/\s+/).length * 0.6);
    const end = Math.min(lines[i + 1]?.at ?? w.endSec, spoken, w.endSec);
    const speaker = typeof n.raw.speaker === 'string' ? n.raw.speaker.trim() : '';
    return { startSec: n.at, endSec: Math.max(end, n.at), text: n.text, ...(speaker ? { speaker } : {}) };
  });
  const language = typeof obj.language === 'string' && obj.language.trim() ? obj.language.trim() : undefined;
  return { notes, segments, ...(language ? { language } : {}) };
}
