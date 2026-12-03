/**
 * The edit as everything downstream of the editor sees it — the cuts, where
 * each pause plays, and the ranges the export renders with their holds —
 * memoised like lib/audio/derived.ts, so the timeline, the time readout, the
 * preview and both export paths select the very same objects from the store.
 */
import { getCutRanges } from "./edits";
import type { HeldRange } from "./exportArgs";
import { memoLast, selectKeepRanges } from "./audio/derived";
import { selectPauseTone, type CleanupStateView } from "./audio/cleanupDerived";
import {
  editClock,
  editedLength,
  heldRanges,
  placeInsertions,
  trackClock,
  type EditClock,
  type PlacedInsertion,
  type TrackClock,
} from "./insertions";
import type { Insertion, ManualCut, TimeRange, Word } from "./types";

/** The slice of editor state these read (structurally `EditorState`). */
export interface EditPlanView extends CleanupStateView {
  insertions: Insertion[];
}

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

/** Every pause with where it plays (lib/insertions.ts). */
export function selectPlacedInsertions(
  s: Pick<EditPlanView, "words" | "manualCuts" | "duration" | "insertions">
): PlacedInsertion[] {
  return placedOf(s.insertions, selectCuts(s), s.duration);
}

const trackOf = memoLast((placed: PlacedInsertion[], duration: number) => trackClock(placed, duration));

/** The timeline's axis: original time with room for every pause. */
export function selectTrackClock(
  s: Pick<EditPlanView, "words" | "manualCuts" | "duration" | "insertions">
): TrackClock {
  return trackOf(selectPlacedInsertions(s), s.duration);
}

const clockOf = memoLast((cuts: TimeRange[], placed: PlacedInsertion[]) => editClock(cuts, placed));

/** Original time to edited time. */
export function selectEditClock(
  s: Pick<EditPlanView, "words" | "manualCuts" | "duration" | "insertions">
): EditClock {
  return clockOf(selectCuts(s), selectPlacedInsertions(s));
}

/** What an export renders. */
export interface EditPlan {
  /** The kept ranges with the pauses held around them. */
  ranges: HeldRange[];
  /** Seconds: kept media plus pauses. */
  editedDuration: number;
  /** Kept ranges, before pauses split any (what an interchange file counts as clips). */
  clipCount: number;
}

const planOf = memoLast(
  (keeps: TimeRange[], placed: PlacedInsertion[], tone: (point: number) => number | null): EditPlan => ({
    ranges: heldRanges(keeps, placed, tone),
    editedDuration: editedLength(keeps, placed),
    clipCount: keeps.length,
  })
);

export function selectEditPlan(s: EditPlanView): EditPlan {
  return planOf(selectKeepRanges(s), selectPlacedInsertions(s), selectPauseTone(s));
}
