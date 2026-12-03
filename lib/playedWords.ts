/**
 * The words of an edit as they're heard, on the edited timeline: each in
 * its own place when it's kept (not deleted, its midpoint outside every
 * cut), and again in every copy that plays it (a duplicated or moved
 * section, lib/insertions.ts). Pauses push what follows them later; speed
 * shortens or lengthens the words it plays. Burned-in captions
 * (lib/captionTrack.ts) and subtitle and transcript exports
 * (lib/serializeTranscript.ts) are both built from this.
 */
import { editClock } from "./clocks";
import { isCopy, lastStartingBy, wordsInRange, type PlacedInsertion } from "./insertions";
import { NORMAL_SPEED, type RateMap } from "./speed";
import type { TimeRange, Word } from "./types";

export interface PlayedWord {
  word: Word;
  /** Edited seconds. */
  start: number;
  end: number;
  /** Original seconds it's heard over (a copy can start or end inside a word). */
  sourceStart: number;
  sourceEnd: number;
  /** The copy it's heard in, or null for its own place. */
  insertion: number | null;
}

/** How the words play: the insertions as placed (pauses and copies) and the speed. */
export interface WordTiming {
  pauses?: readonly PlacedInsertion[];
  rates?: RateMap;
}

/** Every word heard, in the order it's heard. */
export function playedWords(
  words: readonly Word[],
  cuts: readonly TimeRange[],
  { pauses = [], rates = NORMAL_SPEED }: WordTiming = {}
): PlayedWord[] {
  const clock = editClock(cuts, pauses, rates);
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  /**
   * Where a word ending at `t` stops being heard: `t`, or the start of the cut
   * that trims its end off — ahead of whatever plays at the junction that cut
   * leaves (the insertions it took in), as a word ending on an insertion's
   * point is.
   */
  const heardUntil = (t: number) => {
    const i = lastStartingBy(sorted, t);
    return i >= 0 && t < sorted[i].end ? sorted[i].start : t;
  };
  const out: PlayedWord[] = [];
  for (const w of words) {
    if (w.deleted || clock.inCut((w.start + w.end) / 2)) continue;
    // A word starting on an insertion's point is said after it; one ending there, before.
    out.push({
      word: w,
      start: clock.toEdited(w.start, "after"),
      end: clock.toEdited(heardUntil(w.end), "before"),
      sourceStart: w.start,
      sourceEnd: w.end,
      insertion: null,
    });
  }
  let copies = false;
  for (const p of pauses) {
    if (!isCopy(p)) continue;
    const at = clock.atInsertion(p.id, 0);
    if (at === null) continue;
    const { start, end, rate } = p.fill;
    for (const w of wordsInRange(words, { start, end })) {
      copies = true;
      const s0 = Math.max(w.start, start);
      const s1 = Math.min(w.end, end);
      out.push({ word: w, start: at + (s0 - start) / rate, end: at + (s1 - start) / rate, sourceStart: s0, sourceEnd: s1, insertion: p.id });
    }
  }
  return copies ? out.sort((a, b) => a.start - b.start) : out;
}
