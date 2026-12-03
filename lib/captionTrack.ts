/**
 * Lay a transcript out as burned-in captions: which words show, grouped into
 * which cues and lines, and when (see `lib/captionAss.ts` for how a
 * {@link CaptionTrack} is rendered).
 *
 * Everything runs on the **edited** timeline: cues are grouped there — a
 * pause that was cut out doesn't split a caption, and one that's left in
 * does — with the same cue builder as SRT / VTT export, and shown there. A
 * section played twice (a duplicate) is captioned twice, each copy grouped
 * with what plays around it; speed shortens or lengthens captions with the
 * words. The preview shows cues by the playhead's edited time; the export
 * maps them back onto each of its readers' frames (lib/captionReaders.ts).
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
import { placeInsertions, type PlacedInsertion } from "./insertions";
import { playedWords, type WordTiming } from "./playedWords";
import { NORMAL_SPEED, rateMap, type RateMap } from "./speed";
import type { Insertion, SpeedRegion, TimeRange, Word } from "./types";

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
  /** The copy it's said in (a duplicated or moved section), or null for the recording's own place. */
  insertion: number | null;
}

/** Pauses up to this long (edited time) keep the previous caption up until the next one. */
const HOLD_GAP = 0.75;
/** After a longer pause, how long the last caption lingers before clearing. */
const LINGER = 0.4;
/** A one-line caption turns over faster than a two-line one. */
const MAX_CUE_DURATION: Record<1 | 2, number> = { 1: 2.5, 2: 5 };

/**
 * `originalToEdited` and "is this inside a cut" for many times at once, with
 * the edit's insertions and speed (lib/clocks.ts `editClock`, which is this).
 */
export { editClock as editedClock } from "./clocks";

/**
 * The words captions show, on the edited timeline, in the order they're
 * heard (lib/playedWords.ts): in their own place when kept — by midpoint, so
 * a word half trimmed away by a blade cut still reads as said, matching SRT /
 * VTT export — and again in every copy that plays them. Never a `...`
 * disfluency placeholder.
 */
export function captionWords(
  words: Word[],
  cuts: TimeRange[],
  { uppercase = false, ...timing }: { uppercase?: boolean } & WordTiming = {}
): CaptionWord[] {
  const out: CaptionWord[] = [];
  for (const p of playedWords(words, cuts, timing)) {
    const w = p.word;
    if (isDisfluencyPlaceholder(w.text)) continue;
    const text = w.text.trim().replace(/\s+/g, " ");
    if (!text) continue;
    out.push({
      text: uppercase ? text.toLocaleUpperCase() : text,
      start: p.start,
      end: p.end,
      speaker: w.speaker,
      sourceStart: p.sourceStart,
      sourceEnd: p.sourceEnd,
      source: w,
      insertion: p.insertion,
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
  frame: FrameSize,
  pauses: readonly PlacedInsertion[] = [],
  rates: RateMap = NORMAL_SPEED
): CaptionTrack {
  const kept = captionWords(words, cuts, { uppercase: style.uppercase, pauses, rates });
  const allText = kept.map((w) => w.text).join("");
  const layout = captionCueLayout(style, frame, { wide: hasWideChars(allText) });
  const cues = buildCues(splitLongWords(kept, layout.lineChars), layout);

  const out: CaptionTrackCue[] = [];
  cues.forEach((cue, i) => {
    const first = cue.words[0];
    const last = cue.words[cue.words.length - 1];
    const next = cues[i + 1];
    const nextStart = next ? next.words[0].start : Infinity;
    // Through a short pause the caption stays up until the next one replaces
    // it, rather than blinking off; after a long one it lingers briefly.
    const held = next && next.start - cue.end <= HOLD_GAP;
    const start = Math.max(first.start, out.length > 0 ? out[out.length - 1].end : 0);
    let end = held ? nextStart : Math.min(last.end + LINGER, nextStart);
    end = Math.max(end, last.end, start + 0.02);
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
          start: Math.min(end, Math.max(start, w.start)),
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
  frame: FrameSize,
  pauses: readonly PlacedInsertion[] = [],
  rates: RateMap = NORMAL_SPEED
): CaptionBurnIn | null {
  if (!(frame.width >= 2 && frame.height >= 2)) return null;
  const size = { width: Math.round(frame.width), height: Math.round(frame.height) };
  const track = buildCaptionTrack(words, cuts, style, size, pauses, rates);
  return track.cues.length > 0 ? { style, track } : null;
}

/**
 * What a video export burns in: the project's captions as they stand, laid
 * out for the source frame — or null when they're off or there's no video.
 */
export function exportCaptions(
  {
    captions,
    words,
    insertions = [],
    speedRegions = [],
    duration = 0,
  }: { captions: CaptionSettings; words: Word[]; insertions?: Insertion[]; speedRegions?: SpeedRegion[]; duration?: number },
  cuts: TimeRange[],
  video: { videoWidth: number; videoHeight: number } | null
): CaptionBurnIn | null {
  if (!captions.enabled || !video) return null;
  const frame = { width: video.videoWidth, height: video.videoHeight };
  const placed = placeInsertions(insertions, cuts, duration);
  return captionBurnIn(words, cuts, captions.style, frame, placed, rateMap(speedRegions));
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
 * exactly as in the whole track (given the same insertions and speed),
 * without laying out an hour of transcript on every change.
 */
export function captionSampleWords(
  words: Word[],
  cuts: TimeRange[],
  style: CaptionStyle,
  frame: FrameSize,
  time: number,
  { columns = 16, ...timing }: { columns?: number } & WordTiming = {}
): string[] {
  // Original case; the line budget below still follows the style's capitals.
  const kept = captionWords(words, cuts, timing);
  // The word at `time` in its own place (a copy's words play elsewhere).
  const own = kept.flatMap((w, i) => (w.insertion === null ? [i] : []));
  if (own.length === 0) return [];
  let k = own.findIndex((i) => kept[i].sourceEnd > time);
  if (k < 0) k = own.length - 1;
  // Between two words, the one nearer in time.
  if (k > 0) {
    const next = kept[own[k]];
    const prev = kept[own[k - 1]];
    if (time < next.sourceStart && time - prev.sourceEnd < next.sourceStart - time) k -= 1;
  }
  const at = own[k];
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
