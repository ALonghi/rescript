/**
 * The editor as the timeline's context menu reads it (`MenuState`,
 * ./timeline/timelineMenu.ts), for a target: built here for both menus that
 * read it, the timeline's own (components/Timeline.tsx) and the desktop
 * Clip menu (./clipMenuState.ts), so they decide from the same view.
 */
import { getClipSegments, getKeepRanges } from "@/lib/edits";
import { selectCuts, selectEditClock, selectPlacedInsertions, selectSequence, selectTrackClock } from "@/lib/editPlan";
import type { EditorState } from "@/lib/store";
import type { TrackRange } from "@/lib/trackRange";
import type { TimelineTarget } from "./timeline/targets";
import type { MenuState } from "./timeline/timelineMenu";

/** The context menu's view of `s` for `target`; a `range` target is `range` (the selection, unless another is given). */
export function contextMenuState(s: EditorState, target: TimelineTarget, range: TrackRange | null = s.timeRange): MenuState {
  const cuts = selectCuts(s);
  return {
    target,
    words: s.words,
    clips: getClipSegments(getKeepRanges(cuts, s.duration), s.sceneBoundaries),
    cuts,
    manualCuts: s.manualCuts,
    sceneBoundaries: s.sceneBoundaries,
    pauses: selectPlacedInsertions(s),
    regions: s.volumeRegions,
    duration: s.duration,
    playhead: s.insertPlayhead ? null : s.currentTime,
    insertPlayhead: s.insertPlayhead,
    range,
    markers: s.markers,
    clock: selectTrackClock(s),
    edit: selectEditClock(s),
    editedLength: selectSequence(s).length,
    review: s.retakeReview.open,
  };
}
