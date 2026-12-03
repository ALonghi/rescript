import { addManualCut, getCutRanges, isWordCutOut } from "../lib/edits";
import {
  findLongPauses,
  findSilenceCuts,
  findSilenceRanges,
  MIN_SILENCE_DURATION,
  pauseTimeSaved,
  SILENCE_PAD,
  suggestPauseSettings,
} from "../lib/silences";
import type { ManualCut, Word } from "../lib/types";

function nearly(a: number, b: number, eps = 1e-4): boolean {
  return Math.abs(a - b) < eps;
}

function w(
  id: number,
  start: number,
  end: number,
  deleted = false
): Word {
  return { id, text: `w${id}`, start, end, speaker: 0, deleted };
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

{
  // Leading + inter-word + trailing silences above the threshold.
  const words = [w(1, 1.0, 1.5), w(2, 3.0, 3.5)];
  const ranges = findSilenceRanges(words, 5.0);
  assert(ranges.length === 3, `expected 3 silences, got ${ranges.length}`);
  // Leading: flush start, pad before speech.
  assert(nearly(ranges[0]!.start, 0) && nearly(ranges[0]!.end, 1.0 - SILENCE_PAD), "leading");
  // Between words: pad both sides.
  assert(
    nearly(ranges[1]!.start, 1.5 + SILENCE_PAD) &&
      nearly(ranges[1]!.end, 3.0 - SILENCE_PAD),
    "between"
  );
  // Trailing: pad after speech, flush end.
  assert(
    nearly(ranges[2]!.start, 3.5 + SILENCE_PAD) && nearly(ranges[2]!.end, 5.0),
    "trailing"
  );
  console.log("leading/between/trailing: ok");
}

{
  // Tiny inter-word gaps must not count as silence.
  const words = [w(1, 0.5, 1.0), w(2, 1.05, 1.5)];
  const ranges = findSilenceRanges(words, 1.5);
  assert(ranges.length === 1, "only leading silence");
  assert(nearly(ranges[0]!.end, 0.5 - SILENCE_PAD), "leading only");
  console.log("short gaps ignored: ok");
}

{
  // Exactly at the threshold (before pad) should be detected.
  const gap = MIN_SILENCE_DURATION;
  const words = [w(1, 0, 1), w(2, 1 + gap, 2)];
  const ranges = findSilenceRanges(words, 2);
  assert(ranges.length === 1, "threshold silence detected");
  assert(
    nearly(ranges[0]!.start, 1 + SILENCE_PAD) &&
      nearly(ranges[0]!.end, 1 + gap - SILENCE_PAD),
    "padded threshold cut"
  );
  console.log("threshold silence: ok");
}

{
  // Deleted words already cut their span; silence around them is still found,
  // and the already-cut middle is not re-reported.
  const words = [w(1, 0.5, 1.0), w(2, 1.5, 2.0, true), w(3, 3.0, 3.5)];
  const ranges = findSilenceRanges(words, 3.5);
  // Gap 1.0→3.0 minus deleted cut 1.5–2.0 → [1.0,1.5] and [2.0,3.0], each padded.
  assert(ranges.length === 3, `expected leading + 2 remnants, got ${ranges.length}`);
  assert(nearly(ranges[0]!.start, 0) && nearly(ranges[0]!.end, 0.5 - SILENCE_PAD), "leading");
  assert(
    nearly(ranges[1]!.start, 1.0 + SILENCE_PAD) && nearly(ranges[1]!.end, 1.5),
    "before deleted word (flush against existing cut)"
  );
  assert(
    nearly(ranges[2]!.start, 2.0) && nearly(ranges[2]!.end, 3.0 - SILENCE_PAD),
    "after deleted word"
  );
  console.log("around deleted words: ok");
}

{
  // Already-manual-cut silences disappear from the list (button can hide).
  const words = [w(1, 1.0, 1.5), w(2, 3.0, 3.5)];
  const manual: ManualCut[] = [{ id: 1, start: 0, end: 1.0 - SILENCE_PAD }];
  const ranges = findSilenceRanges(words, 5.0, manual);
  assert(ranges.length === 2, `leading already cut; got ${ranges.length}`);
  assert(ranges.every((r) => r.start >= 1.0), "no leading remnant");
  console.log("skips existing manual cuts: ok");
}

{
  // Idempotent: after cutting all detected silences, none remain.
  const words = [w(1, 1.0, 1.5), w(2, 3.0, 3.5)];
  const first = findSilenceRanges(words, 5.0);
  const manual: ManualCut[] = first.map((r, i) => ({
    id: i + 1,
    start: r.start,
    end: r.end,
  }));
  const second = findSilenceRanges(words, 5.0, manual);
  assert(second.length === 0, `expected no remaining silences, got ${second.length}`);
  console.log("idempotent after cut: ok");
}

{
  // A short word between two pauses must survive "Remove silences", and both
  // pauses must stay restorable (the two cuts used to merge across the word).
  const words = [w(1, 0, 1), w(2, 2, 2.15), w(3, 3, 4)];
  let manual: ManualCut[] = [];
  let nextId = 1;
  for (const r of findSilenceRanges(words, 4)) {
    const added = addManualCut(manual, r.start, r.end, nextId);
    manual = added.cuts;
    nextId = added.nextId;
  }
  assert(manual.length === 2, `expected 2 silence cuts, got ${manual.length}`);
  const cuts = getCutRanges(words, 4, manual);
  assert(!isWordCutOut(words[1]!, cuts), "short word stays in the edit");
  assert(findSilenceCuts(words, manual).length === 2, "both silences restorable");
  console.log("short word between silences: ok");
}


/** Apply `ranges` as manual cuts the way the store's `cutRanges` does. */
function cutAll(manual: ManualCut[], ranges: { start: number; end: number }[]): ManualCut[] {
  let cuts = manual;
  let nextId = manual.reduce((m, c) => Math.max(m, c.id), 0) + 1;
  for (const r of ranges) {
    const added = addManualCut(cuts, r.start, r.end, nextId);
    cuts = added.cuts;
    nextId = added.nextId;
  }
  return cuts;
}

/** How long the edit plays between `from` and `to`, given its cuts. */
function playedBetween(words: Word[], duration: number, manual: ManualCut[], from: number, to: number): number {
  const cuts = getCutRanges(words, duration, manual);
  let cut = 0;
  for (const c of cuts) cut += Math.max(0, Math.min(c.end, to) - Math.max(c.start, from));
  return to - from - cut;
}

{
  // Shorten pauses: interior pauses over the threshold keep the target, split
  // evenly around the cut; shorter pauses and word spacing are left alone.
  const words = [w(1, 1.0, 2.0), w(2, 4.0, 5.0), w(3, 5.6, 6.0), w(4, 6.05, 7.0)];
  const pauses = findLongPauses(words, 9.0, [], 1.0, 0.5);
  // Lead-in 1.0 s is not *over* 1.0; 2.0→4.0 is; 5.0→5.6 is under; tail 7→9 is.
  assert(pauses.length === 2, `expected 2 long pauses, got ${pauses.length}`);
  const [mid, tail] = pauses;
  assert(nearly(mid!.before, 2.0) && nearly(mid!.after, 0.5), "interior: 2 s down to 0.5 s");
  assert(mid!.cuts.length === 1 && nearly(mid!.cuts[0]!.start, 2.25) && nearly(mid!.cuts[0]!.end, 3.75),
    `interior cut in the middle: ${JSON.stringify(mid!.cuts)}`);
  // At the end of the media, half the target stays after the last word.
  assert(nearly(tail!.after, 0.25) && nearly(tail!.cuts[0]!.start, 7.25) && nearly(tail!.cuts[0]!.end, 9.0),
    `tail keeps a quarter second: ${JSON.stringify(tail!.cuts)}`);
  assert(nearly(pauseTimeSaved(pauses), 1.5 + 1.75), "time saved");

  // Applied, the pauses play at their target; running it again finds nothing;
  // and "Restore silences" brings them back.
  const manual = cutAll([], pauses.flatMap((p) => p.cuts));
  assert(nearly(playedBetween(words, 9.0, manual, 2.0, 4.0), 0.5), "pause now plays 0.5 s");
  assert(findLongPauses(words, 9.0, manual, 1.0, 0.5).length === 0, "idempotent");
  assert(findSilenceCuts(words, manual).length === 2, "restorable as silences");
  for (const word of words) assert(!isWordCutOut(word, getCutRanges(words, 9.0, manual)), `word ${word.id} kept`);
  console.log("shorten pauses: ok");
}

{
  // A media start: the lead-in keeps half the target right before the first word.
  const words = [w(1, 3.0, 4.0)];
  const [lead] = findLongPauses(words, 4.0, [], 1.0, 0.5);
  assert(lead && nearly(lead.cuts[0]!.start, 0) && nearly(lead.cuts[0]!.end, 2.75), `lead-in cut: ${JSON.stringify(lead?.cuts)}`);
  console.log("lead-in: ok");
}

{
  // What's heard counts: deleting a word between two short pauses joins them
  // into one long one, and the existing cut is worked around.
  const words = [w(1, 0, 1), w(2, 1.6, 2.0, true), w(3, 2.6, 3.5)];
  const [joined, ...rest] = findLongPauses(words, 3.5, [], 1.0, 0.4);
  assert(joined && rest.length === 0, "one joined pause");
  assert(nearly(joined.before, 1.2), `plays 0.6 + 0.6 s: ${joined.before}`);
  const manual = cutAll([], joined.cuts);
  assert(nearly(playedBetween(words, 3.5, manual, 1.0, 2.6), 0.4), "joined pause shortened to 0.4 s");
  // The cuts avoid the deleted word's own span (it's already cut).
  assert(joined.cuts.every((c) => c.end <= 1.6 + 1e-6 || c.start >= 2.0 - 1e-6), "cuts sit beside the deleted word");
  console.log("joined pauses: ok");
}

{
  // A partly cut pause is measured by what still plays.
  const words = [w(1, 0, 1), w(2, 3, 4)];
  const manual: ManualCut[] = [{ id: 1, start: 1.5, end: 2.5 }];
  assert(findLongPauses(words, 4, manual, 1.0, 0.5).length === 0, "1 s still playing is not over 1 s");
  // Bad settings give nothing rather than lengthening anything.
  assert(findLongPauses(words, 4, [], 0.5, 0.5).length === 0, "target must be under the threshold");
  console.log("partly cut and bad settings: ok");
}

{
  // Suggested settings follow the speaker's own pauses.
  const words: Word[] = [];
  let t = 0.5;
  for (let i = 0; i < 12; i++) {
    words.push(w(i + 1, t, t + 2));
    t += 2 + (i % 4 === 3 ? 2.5 : 0.6); // mostly 0.6 s breaks, a few long ones
  }
  const suggestion = suggestPauseSettings(words, t);
  assert(nearly(suggestion.target, 0.6) && nearly(suggestion.longerThan, 1.0), `suggestion: ${JSON.stringify(suggestion)}`);
  const few = suggestPauseSettings(words.slice(0, 2), 10);
  assert(nearly(few.target, 0.5) && nearly(few.longerThan, 1.0), "too few pauses: defaults");
  console.log("suggested settings: ok");
}

console.log("ALL SILENCE TESTS PASSED");
