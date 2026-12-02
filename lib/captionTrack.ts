/**
 * Lay a transcript out as burned-in captions: which words show, grouped into
 * which cues and lines, and when (see `lib/captionAss.ts` for how a
 * {@link CaptionTrack} is rendered).
 *
 * Two clocks are involved. Cues are grouped on the **edited** timeline — a
 * pause that was cut out doesn't split a caption, and one that's left in
 * does — using the same cue builder as SRT / VTT export. Their display times
 * are then given in **original media** time, because that's the clock both
 * the export (captions are drawn onto source frames before the cuts) and the
 * preview (which plays the source and skips the cuts) run on.
 */
import {
  buildCues,
  displayWidth,
  endsSentence,
  graphemes,
  hasWideChars,
  joinCueWords,
  splitCueLines,
  wordSeparator,
  type CueLayout,
} from "./captionCues";
import {
  captionRuns,
  detectCjkRegion,
  fallbacksUsed,
  missingGlyphs,
  type FallbackFonts,
  type FallbackKey,
  type RunFont,
} from "./captionFonts";
import {
  MAX_CAPTION_LINES,
  type CaptionBurnIn,
  type CaptionTrack,
  type CaptionTrackCue,
} from "./captionAss";
import {
  captionMetrics,
  type CaptionSettings,
  type CaptionStyle,
  type FrameSize,
} from "./captionStyle";
import { isDisfluencyPlaceholder } from "./disfluencies";
import type { TimeRange, Word } from "./types";

/** Whether any of `text` falls back to `font` under `style`. */
function fontNeeded(text: string, style: CaptionStyle, font: RunFont): boolean {
  return captionRuns(text, style.font).some((r) => r.font === font);
}

/** A word that will appear in the captions. */
export interface CaptionWord {
  /** Display text (upper-cased when the style asks). */
  text: string;
  /** Edited-timeline seconds (what cue grouping reads). */
  start: number;
  end: number;
  speaker: number;
  /** Original-media seconds: the transcript word's, or a share of it for a split word. */
  sourceStart: number;
  sourceEnd: number;
  /** The transcript word this came from. */
  source: Word;
}

/** Pauses up to this long (edited time) keep the previous caption up until the next one. */
const HOLD_GAP = 0.75;
/** After a longer pause, how long the last caption lingers before clearing. */
const LINGER = 0.4;
/** A one-line caption turns over faster than a two-line one. */
const MAX_CUE_DURATION: Record<1 | 2, number> = { 1: 2.5, 2: 5 };

/**
 * `originalToEdited` and "is this inside a cut" for many times at once:
 * binary search over prefix sums instead of a scan of every cut per word,
 * which matters once "Remove silences" has left thousands of cuts.
 * Same results as `originalToEdited` / `cutRangeAt` in lib/edits.ts.
 */
export function editedClock(cuts: TimeRange[]) {
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  const removedBefore: number[] = [];
  let total = 0;
  for (const c of sorted) {
    removedBefore.push(total);
    total += c.end - c.start;
  }
  /** Index of the last cut starting at or before `t`, or -1. */
  const lastStartingBy = (t: number) => {
    let lo = 0;
    let hi = sorted.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].start <= t) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  };
  return {
    toEdited(t: number): number {
      const i = lastStartingBy(t);
      if (i < 0) return Math.max(0, t);
      const c = sorted[i];
      const removed = removedBefore[i] + Math.min(c.end, t) - c.start;
      return Math.max(0, t - removed);
    },
    inCut(t: number): boolean {
      const i = lastStartingBy(t);
      return i >= 0 && t < sorted[i].end;
    },
  };
}

/**
 * The words captions show, on the edited timeline: not deleted, not a `...`
 * disfluency placeholder, and not inside a cut (by midpoint — a word half
 * trimmed away by a blade cut still reads as said, matching SRT / VTT export).
 */
export function captionWords(
  words: Word[],
  cuts: TimeRange[],
  { uppercase = false }: { uppercase?: boolean } = {}
): CaptionWord[] {
  const clock = editedClock(cuts);
  const out: CaptionWord[] = [];
  for (const w of words) {
    if (w.deleted || isDisfluencyPlaceholder(w.text)) continue;
    const text = w.text.trim().replace(/\s+/g, " ");
    if (!text) continue;
    if (clock.inCut((w.start + w.end) / 2)) continue;
    out.push({
      text: uppercase ? text.toLocaleUpperCase() : text,
      start: clock.toEdited(w.start),
      end: clock.toEdited(w.end),
      speaker: w.speaker,
      sourceStart: w.start,
      sourceEnd: w.end,
      source: w,
    });
  }
  return out;
}

/**
 * Break words wider than a line into line-sized pieces, between graphemes,
 * timed by sharing the word's span out by width. Mostly unspaced CJK — an
 * imported subtitle file's whole cue arrives as one "word" — which would
 * otherwise run past the frame edge, or past the line budget.
 */
export function splitLongWords(words: CaptionWord[], maxColumns: number): CaptionWord[] {
  const out: CaptionWord[] = [];
  for (const w of words) {
    const total = displayWidth(w.text);
    if (total <= maxColumns) {
      out.push(w);
      continue;
    }
    let piece = "";
    let before = 0;
    const emit = () => {
      const width = displayWidth(piece);
      const at = (cols: number, a: number, b: number) => a + ((b - a) * cols) / total;
      out.push({
        ...w,
        text: piece,
        start: at(before, w.start, w.end),
        end: at(before + width, w.start, w.end),
        sourceStart: at(before, w.sourceStart, w.sourceEnd),
        sourceEnd: at(before + width, w.sourceStart, w.sourceEnd),
      });
      before += width;
      piece = "";
    };
    for (const g of graphemes(w.text)) {
      if (piece && displayWidth(piece + g) > maxColumns) emit();
      piece += g;
    }
    if (piece) emit();
  }
  return out;
}

/** The cue layout burned-in captions use for `style` on a `frame`-sized video. */
export function captionCueLayout(
  style: CaptionStyle,
  frame: FrameSize,
  options: { wide?: boolean } = {}
): CueLayout {
  const { lineChars } = captionMetrics(style, frame, options);
  return {
    lineChars,
    maxLines: style.lines,
    maxDuration: MAX_CUE_DURATION[style.lines],
    gap: HOLD_GAP,
    // Count lines as they're drawn, so a cue never needs more than allowed.
    wholeWords: true,
  };
}

/**
 * Build the caption track for an edit. `frame` is the source video's size in
 * display orientation (`videoWidth` × `videoHeight`); line length follows
 * from it and the style, so a vertical video gets shorter lines.
 */
export function buildCaptionTrack(
  words: Word[],
  cuts: TimeRange[],
  style: CaptionStyle,
  frame: FrameSize
): CaptionTrack {
  const kept = captionWords(words, cuts, style);
  const allText = kept.map((w) => w.text).join("");
  const layout = captionCueLayout(style, frame, { wide: hasWideChars(allText) });
  const cues = buildCues(splitLongWords(kept, layout.lineChars), layout);

  const out: CaptionTrackCue[] = [];
  cues.forEach((cue, i) => {
    const first = cue.words[0];
    const last = cue.words[cue.words.length - 1];
    const next = cues[i + 1];
    const nextStart = next ? next.words[0].sourceStart : Infinity;
    // Through a short pause the caption stays up until the next one replaces
    // it, rather than blinking off; after a long one it lingers briefly.
    const held = next && next.start - cue.end <= HOLD_GAP;
    const start = Math.max(first.sourceStart, out.length > 0 ? out[out.length - 1].end : 0);
    let end = held ? nextStart : Math.min(last.sourceEnd + LINGER, nextStart);
    end = Math.max(end, last.sourceEnd, start + 0.02);
    if (end > nextStart) end = Math.max(start + 0.001, nextStart);
    if (end <= start) return;

    const lines = splitCueLines(cue.words, layout.lineChars);
    // Only a run of unbreakable over-long words could need more; keep the
    // cue drawable (and within what the export validator accepts).
    while (lines.length > MAX_CAPTION_LINES) {
      const tail = lines.pop()!;
      lines[lines.length - 1] = [...lines[lines.length - 1], ...tail];
    }
    out.push({
      start,
      end,
      lines: lines.map((line) =>
        line.map((w) => ({
          text: w.text,
          start: Math.min(end, Math.max(start, w.sourceStart)),
        }))
      ),
    });
  });
  return {
    frame: { width: frame.width, height: frame.height },
    cues: out,
    ...(fontNeeded(allText, style, "cjk") ? { cjk: detectCjkRegion(allText) } : {}),
  };
}

/**
 * Captions for a video export, or null when there's nothing to burn in
 * (captions off, an audio project, an unknown frame size, or no words left).
 */
export function captionBurnIn(
  words: Word[],
  cuts: TimeRange[],
  style: CaptionStyle,
  frame: FrameSize
): CaptionBurnIn | null {
  if (!(frame.width >= 2 && frame.height >= 2)) return null;
  const track = buildCaptionTrack(words, cuts, style, {
    width: Math.round(frame.width),
    height: Math.round(frame.height),
  });
  return track.cues.length > 0 ? { style, track } : null;
}

/**
 * What a video export burns in: the project's captions as they stand, laid
 * out for the source frame — or null when they're off or there's no video.
 */
export function exportCaptions(
  { captions, words }: { captions: CaptionSettings; words: Word[] },
  cuts: TimeRange[],
  video: { videoWidth: number; videoHeight: number } | null
): CaptionBurnIn | null {
  if (!captions.enabled || !video) return null;
  return captionBurnIn(words, cuts, captions.style, {
    width: video.videoWidth,
    height: video.videoHeight,
  });
}

/**
 * Whether cue building starts afresh at word `i`: after a speaker change, a
 * pause longer than `gap` (edited time) or the end of a sentence, no cue runs
 * on and none absorbs the next one (see `buildCues`).
 */
function hardBreakBefore(words: CaptionWord[], i: number, gap: number): boolean {
  if (i <= 0 || i >= words.length) return true;
  const prev = words[i - 1];
  const word = words[i];
  return prev.speaker !== word.speaker || word.start - prev.end > gap || endsSentence(prev.text);
}

/** How many words either side of the playhead a thumbnail sample looks at, at most. */
const SAMPLE_REACH = 400;

/**
 * A few words to draw caption style thumbnails with: the start of the caption
 * `style` shows around `time` (original media seconds) — the one with the
 * word being said, or the nearest — up to `columns` wide (see
 * `displayWidth`), in the transcript's own letter case. Empty when nothing is
 * captionable.
 *
 * Only the stretch between the hard breaks either side of the playhead is
 * grouped into cues: grouping restarts at each, so that stretch comes out
 * exactly as in the whole track, without laying out an hour of transcript on
 * every change.
 */
export function captionSampleWords(
  words: Word[],
  cuts: TimeRange[],
  style: CaptionStyle,
  frame: FrameSize,
  time: number,
  columns = 16
): string[] {
  // Original case; the line budget below still follows the style's capitals.
  const kept = captionWords(words, cuts);
  if (kept.length === 0) return [];
  let at = kept.findIndex((w) => w.sourceEnd > time);
  if (at < 0) at = kept.length - 1;
  // Between two words, the one nearer in time.
  if (at > 0 && time < kept[at].sourceStart && time - kept[at - 1].sourceEnd < kept[at].sourceStart - time) {
    at -= 1;
  }
  const layout = captionCueLayout(style, frame, { wide: hasWideChars(joinCueWords(kept)) });
  let from = at;
  while (at - from < SAMPLE_REACH && !hardBreakBefore(kept, from, layout.gap)) from--;
  let to = at + 1;
  while (to - at < SAMPLE_REACH && !hardBreakBefore(kept, to, layout.gap)) to++;
  const cues = buildCues(splitLongWords(kept.slice(from, to), layout.lineChars), layout);
  const source = kept[at].source;
  const cue = cues.find((c) => c.words.some((w) => w.source === source)) ?? cues[0];
  if (!cue) return [];
  const line = splitCueLines(cue.words, layout.lineChars)[0];
  const out: string[] = [];
  let width = 0;
  for (let i = 0; i < line.length && out.length < 4; i++) {
    const next = i > 0 ? wordSeparator(line[i - 1].text, line[i].text) + line[i].text : line[i].text;
    const w = displayWidth(next);
    if (out.length > 0 && width + w > columns) break;
    out.push(line[i].text);
    width += w;
  }
  return out;
}

/**
 * Characters in the captionable words that none of the caption fonts can
 * draw (they'd burn in as boxes), in order of first appearance.
 */
export function unsupportedCaptionChars(
  words: Word[],
  style: CaptionStyle,
  fallbacks: FallbackFonts = {}
): string[] {
  const text = captionWords(words, [], style)
    .map((w) => w.text)
    .join(" ");
  return missingGlyphs(text, style.font, fallbacks);
}

/** The fallback fonts the captionable words need, in fallback order. */
export function captionFallbacksUsed(words: Word[], style: CaptionStyle): FallbackKey[] {
  const text = captionWords(words, [], style)
    .map((w) => w.text)
    .join(" ");
  return fallbacksUsed(text, style.font);
}
