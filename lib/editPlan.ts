/**
 * The edit as everything downstream of the editor sees it — the cuts, where
 * each insertion plays, the speed, the clocks, the play-order sequence and
 * the ranges the export renders with their holds — memoised like
 * lib/audio/derived.ts, so the timeline, the time readout, the preview and
 * both export paths select the very same objects from the store.
 */
import { getCutRanges } from "./edits";
import type { HeldRange } from "./exportArgs";
import { memoLast, selectKeepRanges } from "./audio/derived";
import { selectPauseTone, type CleanupStateView } from "./audio/cleanupDerived";
import { editClock, trackClock, type EditClock, type TrackClock } from "./clocks";
import { isCopy, placeInsertions, type PlacedInsertion } from "./insertions";
import { editSequence, exportRanges, type EditSequence } from "./sequence";
import type { Chapter } from "./chapters";
import { markerChapters } from "./markers";
import { rateMap, type RateMap } from "./speed";
import type { Insertion, ManualCut, Marker, SpeedRegion, TimeRange, Word } from "./types";

/** The slice of editor state these read (structurally `EditorState`). */
export interface EditPlanView extends CleanupStateView {
  insertions: Insertion[];
  speedRegions: SpeedRegion[];
}

type ClockView = Pick<EditPlanView, "words" | "manualCuts" | "duration" | "insertions" | "speedRegions">;

const cutsOf = memoLast((words: Word[], manualCuts: ManualCut[], duration: number) =>
  duration > 0 ? getCutRanges(words, duration, manualCuts) : []
);

/** The cut ranges (`getCutRanges`). */
export function selectCuts(s: Pick<EditPlanView, "words" | "manualCuts" | "duration">): TimeRange[] {
  return cutsOf(s.words, s.manualCuts, s.duration);
}

const placedOf = memoLast((insertions: Insertion[], cuts: TimeRange[], duration: number) =>
  placeInsertions(insertions, cuts, duration)
);

/** Every pause and copy with where it plays (lib/insertions.ts), in play order. */
export function selectPlacedInsertions(
  s: Pick<EditPlanView, "words" | "manualCuts" | "duration" | "insertions">
): PlacedInsertion[] {
  return placedOf(s.insertions, selectCuts(s), s.duration);
}

const ratesOf = memoLast((regions: SpeedRegion[]) => rateMap(regions));

/** The speed the media plays at, as a time map (lib/speed.ts). */
export function selectRates(s: Pick<EditPlanView, "speedRegions">): RateMap {
  return ratesOf(s.speedRegions);
}

const trackOf = memoLast((placed: PlacedInsertion[], duration: number, rates: RateMap) =>
  trackClock(placed, duration, rates)
);

/** The timeline's axis: original time at its speed, with room for every insertion. */
export function selectTrackClock(s: ClockView): TrackClock {
  return trackOf(selectPlacedInsertions(s), s.duration, selectRates(s));
}

const clockOf = memoLast((cuts: TimeRange[], placed: PlacedInsertion[], rates: RateMap) => editClock(cuts, placed, rates));

/** Original time to edited time. */
export function selectEditClock(s: ClockView): EditClock {
  return clockOf(selectCuts(s), selectPlacedInsertions(s), selectRates(s));
}

const sequenceOf = memoLast((keeps: TimeRange[], placed: PlacedInsertion[], rates: RateMap) =>
  editSequence(keeps, placed, rates)
);

/** The edit in play order (lib/sequence.ts). */
export function selectSequence(s: EditPlanView): EditSequence {
  return sequenceOf(selectKeepRanges(s), selectPlacedInsertions(s), selectRates(s));
}

/** What an export renders. */
export interface EditPlan {
  /** The ranges in play order, at their speed, with the pauses held around them. */
  ranges: HeldRange[];
  /** Seconds: everything played. */
  editedDuration: number;
  /** Media pieces in the edit (what an interchange file counts as clips, before pauses split any). */
  clipCount: number;
  sequence: EditSequence;
}

const planOf = memoLast(
  (sequence: EditSequence, tone: (point: number) => number | null): EditPlan => ({
    ranges: exportRanges(sequence, tone),
    editedDuration: sequence.length,
    clipCount: countClips(sequence),
    sequence,
  })
);

/** Media pieces, joined back where only a pause split one (an interchange file's clips). */
function countClips(sequence: EditSequence): number {
  let count = 0;
  let last: { end: number; rate: number; copy: boolean } | null = null;
  for (const piece of sequence.pieces) {
    if (piece.kind !== "media") continue;
    const copy = piece.insertion !== null;
    if (!(last && !copy && !last.copy && Math.abs(last.end - piece.start) < 1e-6 && last.rate === piece.rate)) count++;
    last = { end: piece.end, rate: piece.rate, copy };
  }
  return count;
}

export function selectEditPlan(s: EditPlanView): EditPlan {
  return planOf(selectSequence(s), selectPauseTone(s));
}

/** The playhead as the store has it (lib/store/playbackSlice.ts). */
export interface PlayheadView {
  currentTime: number;
  insertPlayhead: { id: number; offset: number } | null;
}

/**
 * Where the frame on screen is on the edited timeline — what burned-in
 * captions are shown by. Through a pause the frame before it is held, so is
 * its caption (as the export burns it) — before the whole run of pauses at
 * its point, which play back to back on that one frame; pauses opening the
 * edit hold the first frame after them.
 */
export function selectFrameEdited(s: ClockView & PlayheadView): number {
  const clock = selectEditClock(s);
  const at = s.insertPlayhead;
  if (!at) return clock.toEdited(s.currentTime, "after");
  const placed = selectPlacedInsertions(s);
  const i = placed.findIndex((p) => p.id === at.id);
  if (i < 0) return clock.toEdited(s.currentTime, "after");
  if (isCopy(placed[i])) return clock.atInsertion(at.id, at.offset) ?? 0;
  const sameRun = (j: number) => j >= 0 && j < placed.length && !isCopy(placed[j]) && Math.abs(placed[j].point - placed[i].point) <= 1e-6;
  let first = i;
  while (sameRun(first - 1)) first--;
  let last = i;
  while (sameRun(last + 1)) last++;
  const before = clock.atInsertion(placed[first].id, 0) ?? 0;
  return before > 1e-3 ? before - 1e-3 : (clock.atInsertion(placed[last].id, placed[last].duration) ?? 0);
}

/** Track seconds of the playhead: inside a pause or copy, or at the media's time. */
export function selectPlayheadTrack(s: ClockView & PlayheadView): number {
  const clock = selectTrackClock(s);
  const at = s.insertPlayhead;
  const span = at ? clock.span(at.id) : null;
  return span && at ? span.start + Math.min(at.offset, span.end - span.start) : clock.toTrack(s.currentTime);
}

/** Edited seconds of the playhead (where Play Around plays around). */
export function selectPlayheadEdited(s: ClockView & PlayheadView): number {
  const clock = selectEditClock(s);
  const at = s.insertPlayhead;
  return (at ? clock.atInsertion(at.id, at.offset) : null) ?? clock.toEdited(s.currentTime, "after");
}

/** The edit's chapters, from its markers (lib/markers.ts); `untitled(n)` names one without a name. */
export function selectChapters(s: EditPlanView & { markers: Marker[] }, untitled: (n: number) => string): Chapter[] {
  if (s.markers.length === 0) return [];
  return markerChapters(s.markers, selectPlacedInsertions(s), selectEditClock(s), selectSequence(s).length, untitled);
}
