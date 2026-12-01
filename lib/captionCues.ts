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

  const flush = () => {
    if (batch.length === 0) return;
    const cue: Cue<W> = {
      start: batch[0].start,
      end: Math.max(batch[batch.length - 1].end, batch[0].start + 0.02),
      text: joinWords(batch),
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
      cue.text.length <= 24 &&
      cue.end - prev.start <= maxDuration &&
      wrapCueLines(`${prev.text} ${cue.text}`, lineChars).length <= maxLines
    ) {
      prev.end = cue.end;
      prev.text = `${prev.text} ${cue.text}`;
      prev.words = [...prev.words, ...cue.words];
      return;
    }
    cues.push(cue);
  };

  const wouldOverflow = (next: W): boolean => {
    if (!shortCues || batch.length === 0) return false;
    const text = `${joinWords(batch)} ${next.text}`;
    const duration = next.end - batch[0].start;
    if (duration > maxDuration) return true;
    // Let a short lowercase sentence-final token finish the current cue
    // ("… the old" + "exporter.") instead of becoming a one-word orphan.
    if (
      layout.absorbOrphans &&
      endsSentence(next.text) &&
      next.text.length <= 24 &&
      !/^\p{Lu}/u.test(next.text)
    ) {
      return false;
    }
    return wrapCueLines(text, lineChars).length > maxLines || text.length > maxChars;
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

function joinWords(words: CueWord[]): string {
  return words.map((w) => w.text).join(" ");
}

/** True when a word looks like the end of a sentence (ASR usually keeps the mark). */
export function endsSentence(text: string): boolean {
  return /[.!?…。？！]["'"”’」』】）)\]]*$/u.test(text.trim());
}

/**
 * Wrap text to lines of at most `maxChars` characters, breaking at spaces.
 * A single word longer than a line is hard-broken.
 */
export function wrapCueLines(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length <= maxChars) {
      current = next;
      continue;
    }
    if (current) lines.push(current);
    if (word.length <= maxChars) {
      current = word;
    } else {
      for (let i = 0; i < word.length; i += maxChars) {
        const chunk = word.slice(i, i + maxChars);
        if (i + maxChars < word.length) lines.push(chunk);
        else current = chunk;
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Split a cue's words into display lines of at most `maxChars` characters,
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
  for (const w of words) lo = Math.max(lo, w.text.length);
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
  let length = 0;
  for (const w of words) {
    const next = line.length === 0 ? w.text.length : length + 1 + w.text.length;
    if (line.length > 0 && next > maxChars) {
      lines.push(line);
      line = [w];
      length = w.text.length;
    } else {
      line.push(w);
      length = next;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}
