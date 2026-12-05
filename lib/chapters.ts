/**
 * Chapters: the edit's markers as the outputs write them (lib/markers.ts
 * places the markers on the edited timeline). Each chapter runs from its
 * marker to the next one, the last to the end of the edit.
 * - FFMETADATA, which both export engines' ffmpeg muxes into MP4, MOV, MKV
 *   and WebM (and M4A, MP3);
 * - a WebVTT chapters track;
 * - a YouTube description list, which YouTube only takes as chapters when
 *   the first one is at 0:00 — so one is put there when no marker is.
 * Rendered media starts at 0:00 too ({@link chaptersFromStart}): MP4 and M4A
 * stretch the first chapter back to the start, which would put its title on
 * everything before its marker.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { cutText } from "./cutText";

/** A chapter: where it starts on the edited timeline, and its title. */
export interface Chapter {
  start: number;
  title: string;
}

/** More chapters than any edit has. */
export const MAX_CHAPTERS = 1000;
/** Longest chapter title written. */
export const MAX_CHAPTER_TITLE = 200;
/** YouTube's rules for a chapter list to be used: this many chapters, each at least this long. */
export const YOUTUBE_MIN_CHAPTERS = 3;
export const YOUTUBE_MIN_CHAPTER_S = 10;

const EPS = 1e-6;

/** A title cleaned to one line of at most {@link MAX_CHAPTER_TITLE} characters. */
export function cleanChapterTitle(title: string): string {
  return cutText(title.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim(), MAX_CHAPTER_TITLE).trim();
}

/**
 * Chapters as the outputs write them: inside the edit, in order, one per
 * start (the first of several at one time wins), titles cleaned, and a
 * fallback title for one without.
 */
export function tidyChapters(chapters: readonly Chapter[], editedDuration: number, untitled: (n: number) => string): Chapter[] {
  const sorted = chapters
    .filter((c) => Number.isFinite(c.start) && c.start >= -EPS && c.start < editedDuration - EPS)
    .map((c) => ({ start: Math.max(0, c.start), title: cleanChapterTitle(c.title) }))
    .sort((a, b) => a.start - b.start);
  const out: Chapter[] = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    if (last && c.start - last.start < 0.001) continue;
    out.push(c);
  }
  return out.slice(0, MAX_CHAPTERS).map((c, i) => (c.title ? c : { ...c, title: untitled(i + 1) }));
}

/** Chapters from across a process boundary: null when malformed. */
export function parseChapters(value: unknown, editedDuration: number): Chapter[] | null {
  if (!Array.isArray(value) || value.length > MAX_CHAPTERS) return null;
  const out: Chapter[] = [];
  let previous = -Infinity;
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { start, title } = item as Record<string, unknown>;
    if (typeof start !== "number" || !Number.isFinite(start) || start < 0 || start > editedDuration + EPS) return null;
    if (start <= previous || typeof title !== "string" || title.length > MAX_CHAPTER_TITLE) return null;
    if (cleanChapterTitle(title) !== title || title.length === 0) return null;
    previous = start;
    out.push({ start, title });
  }
  return out;
}

/**
 * The chapters as rendered media writes them: from 0:00, the first marker
 * moved there when it's inside the first second, else `introTitle` there. ffmpeg's MP4 muxer (and so M4A and MOV) starts
 * the first chapter at 0 whatever its START, so without this a first marker
 * at 0:18 would name 0:00–0:18 too; every container gets the same list.
 */
export function chaptersFromStart(chapters: readonly Chapter[], introTitle: string): Chapter[] {
  if (chapters.length === 0) return [];
  // A first marker inside the first second starts the edit, as in the YouTube
  // list (`youtubeChapters`), so both lists agree, and a marker a click put at
  // 0.001 doesn't leave a 1 ms intro before it.
  if (Math.floor(chapters[0].start + EPS) === 0) return [{ ...chapters[0], start: 0 }, ...chapters.slice(1)];
  return [{ start: 0, title: cleanChapterTitle(introTitle) || "Intro" }, ...chapters].slice(0, MAX_CHAPTERS);
}

/** A value escaped for an FFMETADATA file (`=`, `;`, `#`, `\` and newlines). */
function metadataValue(text: string): string {
  return text.replace(/[=;#\\\n]/g, (c) => `\\${c}`);
}

/** The chapters as an FFMETADATA file, in milliseconds. */
export function ffmetadata(chapters: readonly Chapter[], editedDuration: number): string {
  const lines = [";FFMETADATA1"];
  const ms = (s: number) => Math.round(s * 1000);
  chapters.forEach((c, i) => {
    const end = chapters[i + 1]?.start ?? editedDuration;
    lines.push("[CHAPTER]", "TIMEBASE=1/1000", `START=${ms(c.start)}`, `END=${Math.max(ms(c.start) + 1, ms(end))}`, `title=${metadataValue(c.title)}`);
  });
  return lines.join("\n") + "\n";
}

/** `hh:mm:ss.mmm`, as WebVTT writes times. */
function vttTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const ms = total % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

/** The chapters as a WebVTT chapters track (`<track kind="chapters">`). */
export function webvttChapters(chapters: readonly Chapter[], editedDuration: number): string {
  const cues = chapters.map((c, i) => {
    const end = chapters[i + 1]?.start ?? editedDuration;
    // A cue's text can't hold a blank line or "-->".
    const title = c.title.replace(/-->/g, "→");
    return `${i + 1}\n${vttTime(c.start)} --> ${vttTime(Math.max(c.start + 0.001, end))}\n${title}`;
  });
  return ["WEBVTT", "", ...cues.flatMap((cue) => [cue, ""])].join("\n");
}

/** `m:ss`, or `h:mm:ss` past an hour (YouTube's own format); `00:00` for the first. */
function youtubeTime(seconds: number, long: boolean): string {
  const total = Math.floor(seconds + EPS);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return long ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * The chapters as YouTube reads them from a description: one per line,
 * timestamp first, starting at 00:00 — with `introTitle` there when no
 * marker is at the very start. Seconds are floored, as YouTube does.
 */
export function youtubeChapters(chapters: readonly Chapter[], editedDuration: number, introTitle: string): string {
  const list = [...chapters];
  if (list.length === 0 || Math.floor(list[0].start + EPS) > 0) list.unshift({ start: 0, title: introTitle });
  else list[0] = { ...list[0], start: 0 };
  const long = editedDuration >= 3600;
  const lines: string[] = [];
  let last = -1;
  for (const c of list) {
    const whole = Math.floor(c.start + EPS);
    // Two on one second can't both be YouTube chapters: the later one wins.
    if (whole === last) lines.pop();
    lines.push(`${youtubeTime(whole, long)} ${c.title}`);
    last = whole;
  }
  return lines.join("\n");
}

/** Whether a YouTube list of these chapters meets YouTube's rules (enough of them, none too short). */
export function youtubeChaptersValid(chapters: readonly Chapter[], editedDuration: number): boolean {
  const starts = [0, ...chapters.map((c) => Math.floor(c.start + EPS)).filter((s) => s > 0)];
  const unique = [...new Set(starts)];
  if (unique.length < YOUTUBE_MIN_CHAPTERS) return false;
  return unique.every((s, i) => (unique[i + 1] ?? editedDuration) - s >= YOUTUBE_MIN_CHAPTER_S);
}
