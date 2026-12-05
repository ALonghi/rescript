/**
 * The timeline's targets (./targets.ts) as the editor's selection and
 * playhead: what a press or a right-click selects (Finder-style: the thing
 * under it), what the menu key opens on, where a press puts the playhead,
 * and the selection's span on the track, which a drag on it moves. The
 * context menu's keys are true because what it's opened on is selected
 * (./timelineMenu.ts): whichever way it opens, its target goes through
 * `selectTarget`.
 */
import { selectPlayheadTrack } from "@/lib/editPlan";
import { selectionSpan } from "@/lib/rangeSelection";
import { useEditorStore, type EditorState } from "@/lib/store";
import { insertionRange } from "@/lib/trackRange";
import type { ClipSegment } from "@/lib/types";
import type { TrackScale } from "./geometry";
import { timelineTargetAt, type TargetScene, type TimelineTarget } from "./targets";

/** Select `target`, and only it: what a click on it, or its menu opening, selects. */
export function selectTarget(target: TimelineTarget): void {
  const store = useEditorStore.getState();
  switch (target.kind) {
    case "pause":
      store.selectInsertion(target.id);
      return;
    case "copy": {
      const copy = store.insertions.find((i) => i.id === target.id);
      if (copy) store.setTimeRange(insertionRange(copy));
      return;
    }
    case "cut":
      store.setSelectedCutIndex(target.index);
      return;
    case "word":
      store.setSelectedWords([target.wordId]);
      return;
    case "marker":
      store.selectMarker(target.id);
      return;
    case "range":
      return;
    case "clip":
    case "split":
    case "insertion-split":
    case "empty":
      store.setTimeRange(null);
      store.setSelectedClipIndex(target.kind === "clip" ? target.index : null);
      store.setSelectedCutIndex(null);
      store.selectInsertion(null);
      store.selectMarker(null);
  }
}

/**
 * What the keyboard's menu key (Shift+F10) opens the menu on: the
 * selection, else what's at the playhead — the pause or copy it's in, or
 * what's under it on the track.
 */
export function keyboardTarget(s: EditorState, scene: TargetScene): TimelineTarget {
  if (s.selectedMarkerId !== null) return { kind: "marker", id: s.selectedMarkerId };
  if (s.timeRange) return { kind: "range" };
  const head = s.insertPlayhead;
  if (s.selectedInsertionId !== null) {
    // At the playhead when it's in it (as the selected clip's is), else its middle.
    const pause = s.insertions.find((i) => i.id === s.selectedInsertionId);
    const offset = head?.id === s.selectedInsertionId ? head.offset : (pause?.duration ?? 0) / 2;
    return { kind: "pause", id: s.selectedInsertionId, offset };
  }
  if (head) {
    const copy = s.insertions.find((i) => i.id === head.id && i.fill.kind === "range");
    return copy ? { kind: "copy", id: copy.id, offset: head.offset } : { kind: "pause", id: head.id, offset: head.offset };
  }
  if (s.selectedCutIndex !== null) return { kind: "cut", index: s.selectedCutIndex, time: s.currentTime };
  const clip = scene.clips.find((c) => c.index === s.selectedClipIndex);
  if (clip) {
    const inside = s.currentTime > clip.start && s.currentTime < clip.end;
    return { kind: "clip", index: clip.index, time: inside ? s.currentTime : (clip.start + clip.end) / 2 };
  }
  return timelineTargetAt(selectPlayheadTrack(s) * scene.scale.pps, "track", scene);
}

/** Move the playhead to track x: into the pause or copy there, or onto the media. */
export function seekToX(scale: TrackScale, x: number): void {
  const at = scale.at(x);
  const store = useEditorStore.getState();
  if (at.span) store.seekToInsertion(at.span.insertion.id, at.offset);
  else store.seekTo(at.t);
}

/** The selection's span on the track (what a drag on it moves). */
export function selectedSpan(scale: TrackScale, clips: readonly ClipSegment[]) {
  const s = useEditorStore.getState();
  return selectionSpan(scale.clock, {
    timeRange: s.timeRange,
    insertionId: s.selectedInsertionId,
    clip: clips.find((c) => c.index === s.selectedClipIndex) ?? null,
  });
}
