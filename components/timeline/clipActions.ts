/**
 * The edits the keyboard and the desktop's Clip menu make without a pointer:
 * - at the playhead: Split, Add Pause, Trim Start / End to Playhead, Add
 *   Marker (inside a pause or a copy, S splits that one; there's no clip
 *   there to trim);
 * - the selection itself: I and O set a range's ends at the playhead, X
 *   takes the clip under it, Esc lets go of whatever's selected;
 * - on the selection, or what's under the playhead when nothing is: Delete,
 *   Duplicate, Move or Copy to Start, Speed, Mute and Bleep;
 * - playing it: Play Range (round and round) and Play Around; and the
 *   transport's 5-second skips.
 * One place, so the shortcut, the menu bar and the timeline's context menu
 * (./timelineMenu.ts, which shows the same keys) always do the same thing.
 */
import { getClipSegments, getCutRanges, getKeepRanges, isWordCutOut } from "@/lib/edits";
import {
  selectCuts,
  selectEditClock,
  selectPlacedInsertions,
  selectPlayheadEdited,
  selectPlayheadTrack,
  selectSequence,
  selectTrackClock,
} from "@/lib/editPlan";
import { markerEdited } from "@/lib/markers";
import { markIn, markOut, rangeAt } from "@/lib/rangeSelection";
import { aroundSpanWindow, aroundWindow, rangeWindow, type PlayWindow } from "@/lib/sequencePlayback";
import type { EditorState } from "@/lib/store";
import { volumeOfSpans } from "@/lib/audio/regions";
import { anchorEdited, baseRange, insertionRange, rangeParts, rangeTrack, type TrackRange } from "@/lib/trackRange";
import type { ClipSegment } from "@/lib/types";
import { playheadCommand, runTimelineCommand, soundTarget, soundToggle } from "./timelineCommands";

/** The Clip menu's speed items, by the speed they set. */
export const SPEED_ACTIONS = {
  "speed-0.5": 0.5,
  "speed-0.75": 0.75,
  "speed-1": 1,
  "speed-1.25": 1.25,
  "speed-1.5": 1.5,
  "speed-2": 2,
} as const;
export type SpeedAction = keyof typeof SPEED_ACTIONS;

/** Mirrors `ClipMenuAction` in types/rescript-desktop.d.ts and electron/menu.ts. */
export type ClipAction =
  | "split"
  | "add-pause"
  | "trim-start"
  | "trim-end"
  | "delete"
  | "mark-in"
  | "mark-out"
  | "select-clip"
  | "clear-selection"
  | "duplicate"
  | "copy-to-start"
  | "move-to-start"
  | "add-marker"
  | "play-range"
  | "play-around"
  | "mute"
  | "bleep"
  | SpeedAction;

function clipsOf(s: EditorState): ClipSegment[] {
  return getClipSegments(getKeepRanges(selectCuts(s), s.duration), s.sceneBoundaries);
}

/**
 * The range an edit without a pointer acts on: the selected range (or
 * words), pause, copy or clip — else whatever's under the playhead.
 */
export function actionRange(s: EditorState): TrackRange | null {
  if (s.timeRange) return s.timeRange;
  if (s.selectedInsertionId != null) {
    const i = s.insertions.find((x) => x.id === s.selectedInsertionId);
    if (i) return insertionRange(i);
  }
  const clips = clipsOf(s);
  if (s.selectedClipIndex != null) {
    const clip = clips.find((c) => c.index === s.selectedClipIndex);
    if (clip) return baseRange(clip);
  }
  return rangeAt(selectTrackClock(s), clips, selectPlayheadTrack(s));
}

/** Edited seconds of a range's ends, in order; null when an end is gone. */
export function editedSpan(s: EditorState, range: TrackRange): { start: number; end: number } | null {
  const edit = { edit: selectEditClock(s) };
  const a = anchorEdited(edit, range.from);
  const b = anchorEdited(edit, range.to);
  return a === null || b === null ? null : { start: Math.min(a, b), end: Math.max(a, b) };
}

/**
 * What Play Around plays from the keyboard: around what's selected — the
 * range, pause or copy; the cut's junction; the marker — else around where
 * the playhead is: the pause or copy it's in, or its point. (The timeline's
 * menu shows ⇧/ on the entry that plays the same.)
 */
export function playAroundWindow(s: EditorState): PlayWindow | null {
  const length = selectSequence(s).length;
  const around = (range: TrackRange) => {
    const span = editedSpan(s, range);
    return span ? aroundSpanWindow(span.start, span.end, length) : null;
  };
  const selected = s.timeRange ?? (s.selectedInsertionId != null ? actionRange(s) : null);
  if (selected) return around(selected);
  const cut = s.selectedCutIndex != null ? selectCuts(s)[s.selectedCutIndex] : undefined;
  const marker = s.selectedMarkerId != null ? s.markers.find((m) => m.id === s.selectedMarkerId) : undefined;
  const inside = s.insertPlayhead ? s.insertions.find((i) => i.id === s.insertPlayhead!.id) : undefined;
  if (!cut && !marker && inside) return around(insertionRange(inside));
  const at = cut
    ? selectEditClock(s).toEdited(cut.end, "after")
    : marker
      ? markerEdited(marker, selectPlacedInsertions(s), selectEditClock(s))
      : selectPlayheadEdited(s);
  return length > 0 ? aroundWindow(at, length) : null;
}

/**
 * What ⌫ does to the selection: removes it ("delete": a marker, a pause or
 * copy, a range or words not all cut, a clip clicked with no words) or
 * brings it back ("restore": a cut, or a range or words all cut already);
 * null with nothing selected.
 */
export function selectionDeleteKind(s: EditorState): "delete" | "restore" | null {
  if (s.selectedMarkerId != null || s.selectedInsertionId != null) return "delete";
  if (s.selectedCutIndex != null) return "restore";
  if (s.timeRange && !s.timeRange.words) {
    const clock = selectTrackClock(s);
    const span = rangeTrack(clock, s.timeRange);
    const parts = span ? rangeParts(clock, span.start, span.end) : null;
    const base = parts?.base;
    const allCut =
      !!base && parts.inserts.length === 0 && selectCuts(s).some((c) => c.start <= base.start + 1e-4 && c.end >= base.end - 1e-4);
    return allCut ? "restore" : "delete";
  }
  if (s.selectedWordIds.length > 0) {
    const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
    const ids = new Set(s.selectedWordIds);
    const selected = s.words.filter((w) => ids.has(w.id));
    return selected.length > 0 && selected.every((w) => isWordCutOut(w, cuts)) ? "restore" : "delete";
  }
  return s.selectedClipIndex != null ? "delete" : null;
}

/**
 * Delete what's selected, or bring it back ({@link selectionDeleteKind}).
 * Returns whether it did something: nothing selected, or a delete or
 * restore that would change nothing (part of a deleted word), isn't, and
 * leaves the key to whatever else wants it.
 */
export function deleteSelection(s: EditorState): boolean {
  const kind = selectionDeleteKind(s);
  if (kind === null) return false;
  if (s.selectedMarkerId != null) {
    s.removeMarker(s.selectedMarkerId);
    return true;
  }
  if (s.selectedInsertionId != null) {
    s.removeInsertion(s.selectedInsertionId);
    return true;
  }
  if (s.selectedCutIndex != null) return s.restoreSelectedCut();
  if (s.timeRange && !s.timeRange.words) return kind === "restore" ? s.restoreTimeRange() : s.deleteTimeRange();
  if (s.selectedWordIds.length > 0) {
    if (kind === "restore") s.restoreWords(s.selectedWordIds);
    else s.deleteWords(s.selectedWordIds);
    s.setSelectedWords([]);
    return true;
  }
  return s.deleteSelectedClip();
}

/** Esc: let go of whatever's selected. Returns whether anything was. */
export function clearSelection(s: EditorState): boolean {
  const any =
    s.timeRange !== null ||
    s.selectedWordIds.length > 0 ||
    s.selectedClipIndex !== null ||
    s.selectedCutIndex !== null ||
    s.selectedInsertionId !== null ||
    s.selectedMarkerId !== null;
  if (!any) return false;
  s.setTimeRange(null);
  s.setSelectedClipIndex(null);
  s.setSelectedCutIndex(null);
  s.selectInsertion(null);
  s.selectMarker(null);
  return true;
}

/** The selected clip, when `range` is the whole of it (as `actionRange` gives it). */
function selectedClipOf(s: EditorState, range: TrackRange): number | null {
  const clip = s.selectedClipIndex != null ? clipsOf(s).find((c) => c.index === s.selectedClipIndex) : undefined;
  const { from, to } = range;
  const whole = !!clip && from.kind === "base" && to.kind === "base" && from.t === clip.start && to.t === clip.end;
  return whole && !range.words ? clip.index : null;
}

/**
 * ⇧M / ⇧B: mute or bleep the range (the selection, or what's under the
 * playhead); one that's muted (bleeped) already comes back on. The same
 * sound, toggled the same way, as the context menu's Mute and Bleep
 * (`soundTarget`, `soundToggle`): words selected are their words; a clip
 * selected stays selected.
 */
export function toggleRangeSound(s: EditorState, range: TrackRange, bleep: boolean): boolean {
  const sound = soundTarget({ words: s.words, duration: s.duration, clock: selectTrackClock(s) }, range, selectedClipOf(s, range));
  if (!sound) return false;
  runTimelineCommand(sound.set(soundToggle(volumeOfSpans(s.volumeRegions, sound.spans), bleep).change), s);
  return true;
}

/**
 * Back / Forward 5 s: `seconds` on from where the playhead is in the edit
 * (inside a copy, `currentTime` is its source, somewhere else), and no
 * further than the edit's ends.
 */
export function skipPlayhead(s: EditorState, seconds: number): void {
  const length = selectSequence(s).length;
  s.seekToEdited(Math.min(Math.max(0, selectPlayheadEdited(s) + seconds), length));
}

const PLAYHEAD_KEYS = { split: "s", "add-pause": "p", "trim-start": "q", "trim-end": "w" } as const;

/** Carry out `action` on the editor as it stands; returns whether it applied. */
export function runClipAction(action: ClipAction, s: EditorState): boolean {
  if (s.status !== "ready") return false;
  const onRange = (run: (range: TrackRange) => boolean) => {
    const range = actionRange(s);
    return range ? run(range) : false;
  };
  switch (action) {
    case "delete":
      return deleteSelection(s);
    case "split":
    case "add-pause":
    case "trim-start":
    case "trim-end": {
      const command = playheadCommand(PLAYHEAD_KEYS[action], {
        words: s.words,
        clips: clipsOf(s),
        pauses: selectPlacedInsertions(s),
        cuts: selectCuts(s),
        sceneBoundaries: s.sceneBoundaries,
        duration: s.duration,
        currentTime: s.currentTime,
        insertPlayhead: s.insertPlayhead,
      });
      if (!command) return false;
      runTimelineCommand(command, s);
      return true;
    }
    case "mark-in":
    case "mark-out": {
      const clock = selectTrackClock(s);
      const mark = action === "mark-in" ? markIn : markOut;
      const range = mark(clock, s.timeRange, selectPlayheadTrack(s));
      if (!range) return false;
      s.setTimeRange(range);
      return true;
    }
    case "select-clip": {
      const range = rangeAt(selectTrackClock(s), clipsOf(s), selectPlayheadTrack(s));
      if (!range) return false;
      s.setTimeRange(range);
      return true;
    }
    case "clear-selection":
      return clearSelection(s);
    case "duplicate":
      return onRange((r) => s.duplicateTimeRange(r));
    case "copy-to-start":
      return onRange((r) => s.copyTimeRangeToStart(r));
    case "move-to-start":
      return onRange((r) => s.moveTimeRangeToStart(r));
    case "add-marker":
      return s.addMarker() !== null;
    case "mute":
    case "bleep":
      return onRange((r) => toggleRangeSound(s, r, action === "bleep"));
    case "play-range":
      return onRange((r) => {
        const span = editedSpan(s, r);
        if (!span || span.end - span.start < 1e-3) return false;
        s.playWindowed(rangeWindow(span.start, span.end));
        return true;
      });
    case "play-around": {
      const window = playAroundWindow(s);
      if (!window) return false;
      s.playWindowed(window);
      return true;
    }
    default: {
      const rate = (SPEED_ACTIONS as Record<string, number>)[action];
      return rate !== undefined ? onRange((r) => s.setTimeRangeSpeed(rate, r)) : false;
    }
  }
}
