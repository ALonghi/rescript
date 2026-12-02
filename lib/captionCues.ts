/**
 * Grouping timed words into caption cues, shared by subtitle export (SRT /
 * VTT, `lib/serializeTranscript.ts`) and burned-in captions
 * (`lib/captionTrack.ts`).
 *
 * Import-free so the Electron main process can bundle anything built on it.
 */

/** The fields cue building reads; callers may carry more (kept on `cue.words`). */
export interface CueWord {
  text: string;
  start: number;
  end: number;
  speaker: number;
}

/** How big a cue may get. */
export interface CueLayout {
  /** Preferred line width when wrapping, in characters. */
  lineChars: number;
  /** Most lines one cue may wrap to. */
  maxLines: number;
  /** Soft max characters of text in one cue. Defaults to `lineChars * maxLines`. */
  maxChars?: number;
  /** Max on-screen duration of one cue, in seconds. */
  maxDuration: number;
  /** Split a cue when the pause between consecutive words exceeds this (seconds). */
  gap: number;
  /**
   * Let a short lowercase sentence-final word finish a cue even past
   * `maxLines` / `maxChars`, rather than strand it as a one-word cue. Fine for
   * subtitle files, where players wrap freely; burned-in captions keep to the
   * line budget they were laid out for.
   */
  absorbOrphans?: boolean;
  /**
   * Count a cue's lines the way burned-in captions draw them: whole words,
   * greedily filled ({@link splitCueLines}). Off, lines are counted as
   * subtitle files wrap them ({@link wrapCueLines}), which may break inside an
   * over-long word.
   */
  wholeWords?: boolean;
}

/** SRT / VTT defaults: two 42-character lines, at most 5 s. */
export const SUBTITLE_CUE_LAYOUT: CueLayout = {
  lineChars: 42,
  maxLines: 2,
  maxChars: 84,
  maxDuration: 5,
  gap: 0.75,
  absorbOrphans: true,
};

export interface Cue<W extends CueWord = CueWord> {
  start: number;
  end: number;
  /** Words joined by single spaces. */
  text: string;
  speaker: number;
  words: W[];
}

/**
 * Group timed words into caption cues.
 *
 * Always splits on speaker change and pauses longer than `layout.gap`. When
 * `shortCues` is on (the default), also splits after sentence-ending
 * punctuation and caps each cue's duration, character count and wrapped line
 * count, so continuous speech can't produce one oversized on-screen block.
 * With `shortCues` off, only speaker changes and pauses split (legacy long
 * cues).
 */
export function buildCues<W extends CueWord>(
  words: W[],
  layout: CueLayout = SUBTITLE_CUE_LAYOUT,
  shortCues = true
): Cue<W>[] {
  const { lineChars, maxLines, maxDuration, gap } = layout;
  const maxChars = layout.maxChars ?? lineChars * maxLines;
  const cues: Cue<W>[] = [];
  let batch: W[] = [];
  const lineCount = (ws: W[]) =>
    layout.wholeWords
      ? greedyLines(ws, lineChars).length
      : wrapCueLines(joinCueWords(ws), lineChars).length;

  const flush = () => {
    if (batch.length === 0) return;
    const cue: Cue<W> = {
      start: batch[0].start,
      end: Math.max(batch[batch.length - 1].end, batch[0].start + 0.02),
      text: joinCueWords(batch),
      speaker: batch[0].speaker,
      words: batch,
    };
    batch = [];

    // Absorb tiny trailing fragments (e.g. a lone "exporter.") into the previous
    // cue when the previous cue was mid-sentence and the fragment still fits.
    const prev = cues[cues.length - 1];
    if (
      shortCues &&
      prev &&
      prev.speaker === cue.speaker &&
      !endsSentence(prev.text) &&
      cue.start - prev.end <= gap &&
      cue.end - cue.start < 1.25 &&
      displayWidth(cue.text) <= 24 &&
      cue.end - prev.start <= maxDuration &&
      lineCount([...prev.words, ...cue.words]) <= maxLines
    ) {
      prev.end = cue.end;
      prev.words = [...prev.words, ...cue.words];
      prev.text = joinCueWords(prev.words);
      return;
    }
    cues.push(cue);
  };

  const wouldOverflow = (next: W): boolean => {
    if (!shortCues || batch.length === 0) return false;
    const candidate = [...batch, next];
    const text = joinCueWords(candidate);
    const duration = next.end - batch[0].start;
    if (duration > maxDuration) return true;
    // Let a short lowercase sentence-final token finish the current cue
    // ("… the old" + "exporter.") instead of becoming a one-word orphan.
    if (
      layout.absorbOrphans &&
      endsSentence(next.text) &&
      displayWidth(next.text) <= 24 &&
      !/^\p{Lu}/u.test(next.text)
    ) {
      return false;
    }
    return lineCount(candidate) > maxLines || displayWidth(text) > maxChars;
  };

  for (const w of words) {
    const last = batch[batch.length - 1];
    if (last) {
      const speakerOrGap = w.speaker !== last.speaker || w.start - last.end > gap;
      if (speakerOrGap || wouldOverflow(w)) flush();
    }
    batch.push(w);
    // Prefer a new cue after each sentence so timestamps stay line/sentence sized.
    if (shortCues && endsSentence(w.text)) flush();
  }
  flush();
  return cues;
}

/**
 * Scripts written without spaces between words. ASR emits them as separate
 * tokens (often one per character), which must not be spaced out when joined.
 */
const NO_SPACE_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u3000-\u303f\uff00-\uffef]/u;

/** The last character of `text` (a whole surrogate pair), without copying the string. */
function lastChar(text: string): string {
  const cp = text.codePointAt(text.length - 2);
  return cp !== undefined && cp > 0xffff ? text.slice(-2) : text.slice(-1);
}

/** The first character of `text` (a whole surrogate pair). */
function firstChar(text: string): string {
  const cp = text.codePointAt(0);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

/** What goes between two words: nothing where either side's script has no spaces. */
export function wordSeparator(before: string, after: string): string {
  return NO_SPACE_SCRIPT.test(lastChar(before)) || NO_SPACE_SCRIPT.test(firstChar(after))
    ? ""
    : " ";
}

/** Join words with {@link wordSeparator}: "the quick fox", "今日は晴れ", "我用iPhone". Linear. */
export function joinCueWords(words: readonly { text: string }[]): string {
  let out = "";
  for (let i = 0; i < words.length; i++) {
    out += i === 0 ? words[i].text : wordSeparator(words[i - 1].text, words[i].text) + words[i].text;
  }
  return out;
}

/** East Asian Wide / Fullwidth characters (and emoji), which take two columns. */
const WIDE =
  // eslint-disable-next-line security/detect-unsafe-regex -- one character class, no repetition: matches a single code point
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;
const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * User-perceived characters, so a break never splits an emoji sequence or a
 * letter from its combining accent. Code points where Intl.Segmenter is missing.
 */
export function graphemes(text: string): string[] {
  if (!graphemeSegmenter) return [...text];
  return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
}

/** Whether `text` has any wide (two-column) character. */
export function hasWideChars(text: string): boolean {
  return WIDE.test(text);
}

/** Characters that take no column of their own. */
const ZERO_WIDTH = /[\p{M}\u200b-\u200f\u2060\ufe00-\ufe0f]/u;

/**
 * Width in columns, the unit line lengths are counted in: one per character,
 * two for a wide (CJK) one, none for combining marks and joiners — so a
 * 42-column line holds 42 Latin letters or 21 Chinese characters. Equals
 * `text.length` for ASCII.
 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += WIDE.test(ch) ? 2 : ZERO_WIDTH.test(ch) ? 0 : 1;
  return width;
}

/** True when a word looks like the end of a sentence (ASR usually keeps the mark). */
export function endsSentence(text: string): boolean {
  return /[.!?…。？！]["'"”’」』】）)\]]*$/u.test(text.trim());
}

/**
 * Wrap text to lines of at most `maxChars` columns ({@link displayWidth}),
 * breaking at spaces. A run longer than a line — one over-long word, or
 * unspaced CJK text — is broken between characters.
 */
export function wrapCueLines(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (displayWidth(next) <= maxChars) {
      current = next;
      continue;
    }
    if (current) lines.push(current);
    if (displayWidth(word) <= maxChars) {
      current = word;
      continue;
    }
    current = "";
    for (const ch of graphemes(word)) {
      if (current && displayWidth(current + ch) > maxChars) {
        lines.push(current);
        current = "";
      }
      current += ch;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Split a cue's words into display lines of at most `maxChars` columns,
 * keeping words whole (an over-long word gets a line to itself). Balanced:
 * when the words need N lines, the break points are chosen so the lines come
 * out as even as possible rather than leaving a stub on the last one —
 * "the quick brown fox jumps / over" reads worse than "the quick brown / fox
 * jumps over".
 */
export function splitCueLines<W extends { text: string }>(words: W[], maxChars: number): W[][] {
  if (words.length === 0) return [];
  const greedy = greedyLines(words, maxChars);
  if (greedy.length <= 1) return greedy;
  // Narrow the width as far as it goes without needing another line.
  let lo = 1;
  let hi = maxChars;
  for (const w of words) lo = Math.max(lo, displayWidth(w.text));
  lo = Math.min(lo, hi);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (greedyLines(words, mid).length <= greedy.length) hi = mid;
    else lo = mid + 1;
  }
  return greedyLines(words, hi);
}

function greedyLines<W extends { text: string }>(words: W[], maxChars: number): W[][] {
  const lines: W[][] = [];
  let line: W[] = [];
  for (const w of words) {
    if (line.length > 0 && displayWidth(joinCueWords([...line, w])) > maxChars) {
      lines.push(line);
      line = [w];
    } else {
      line.push(w);
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}
