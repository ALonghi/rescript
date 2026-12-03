/**
 * What the timeline's context menu and shortcuts do, as commands: plain data
 * a menu entry carries, carried out through the store's actions by
 * `runTimelineCommand`. And the edit a playhead shortcut makes
 * (`playheadCommand`). ./timelineMenu.ts decides which commands a target
 * offers; components/timeline/clipActions.ts runs the keyboard's.
 */
import type { VolumeChange } from "@/lib/audio/regions";
import { MIN_CLIP_DURATION } from "@/lib/edits";
import { DEFAULT_PAUSE_S, pausePointNear, type PlacedInsertion } from "@/lib/insertions";
import type { PlayWindow } from "@/lib/sequencePlayback";
import type { MarkerAnchor } from "@/lib/store/markersSlice";
import type { TrackRange } from "@/lib/trackRange";
import type { ClipSegment, TimeRange, Word } from "@/lib/types";

export type TimelineCommand =
  | { type: "split"; at: number }
  | { type: "add-pause"; at: number; seconds: number }
  | { type: "pause-length"; id: number; seconds: number }
  | { type: "delete-pause"; id: number }
  | { type: "trim"; edge: "in" | "out"; from: number; to: number }
  | { type: "delete-clip"; index: number }
  | { type: "restore-cut"; index: number }
  | { type: "join"; id: number }
  | { type: "delete-word"; id: number }
  | { type: "restore-word"; id: number }
  | { type: "range-volume"; range: TimeRange; change: VolumeChange }
  | { type: "word-volume"; id: number; change: VolumeChange }
  /** A range of the track (the selection, a clip, a copy): lib/rangeOps.ts. */
  | { type: "range-delete"; range: TrackRange }
  | { type: "range-restore"; range: TrackRange }
  | { type: "range-sound"; range: TrackRange; change: VolumeChange }
  | { type: "range-pause"; range: TrackRange; seconds: number }
  | { type: "duplicate"; range: TrackRange }
  | { type: "copy-to-start"; range: TrackRange }
  | { type: "move-to-start"; range: TrackRange }
  | { type: "speed"; range: TrackRange; rate: number }
  /** Play Range, Play Around. */
  | { type: "play"; window: PlayWindow }
  | { type: "add-marker"; anchor: MarkerAnchor }
  /** Name a marker on the ruler, in place. */
  | { type: "rename-marker"; id: number }
  | { type: "delete-marker"; id: number };

/** The store actions commands go through (a subset of `EditorState`). */
export interface TimelineActions {
  splitAt: (t: number) => boolean;
  addPause: (at: number, seconds?: number) => number | null;
  setPauseDuration: (id: number, seconds: number) => void;
  removeInsertion: (id: number) => void;
  trimEdge: (edge: "in" | "out", from: number, to: number) => void;
  setSelectedClipIndex: (index: number | null) => void;
  deleteSelectedClip: () => boolean;
  setSelectedCutIndex: (index: number | null) => void;
  restoreSelectedCut: () => boolean;
  removeSceneBoundary: (id: number) => void;
  deleteWords: (ids: number[]) => void;
  restoreWords: (ids: number[]) => void;
  setSelectedWords: (ids: number[]) => void;
  setRangeVolume: (range: TimeRange, change: VolumeChange) => void;
  setWordsVolume: (ids: number[], change: VolumeChange) => void;
  deleteTimeRange: (range?: TrackRange) => boolean;
  restoreTimeRange: (range?: TrackRange) => boolean;
  setTimeRangeVolume: (change: VolumeChange, range?: TrackRange) => boolean;
  addPauseAfterRange: (seconds?: number, range?: TrackRange) => boolean;
  duplicateTimeRange: (range?: TrackRange) => boolean;
  copyTimeRangeToStart: (range?: TrackRange) => boolean;
  moveTimeRangeToStart: (range?: TrackRange) => boolean;
  setTimeRangeSpeed: (rate: number, range?: TrackRange) => boolean;
  playWindowed: (window: PlayWindow) => void;
  addMarker: (anchor?: MarkerAnchor, name?: string) => number | null;
  editMarkerName: (id: number | null) => void;
  removeMarker: (id: number) => void;
}

/** Carry out a menu choice. */
export function runTimelineCommand(command: TimelineCommand, actions: TimelineActions): void {
  switch (command.type) {
    case "split":
      actions.splitAt(command.at);
      return;
    case "add-pause":
      actions.addPause(command.at, command.seconds);
      return;
    case "pause-length":
      actions.setPauseDuration(command.id, command.seconds);
      return;
    case "delete-pause":
      actions.removeInsertion(command.id);
      return;
    case "trim":
      actions.trimEdge(command.edge, command.from, command.to);
      return;
    case "delete-clip":
      actions.setSelectedClipIndex(command.index);
      actions.deleteSelectedClip();
      return;
    case "restore-cut":
      actions.setSelectedCutIndex(command.index);
      actions.restoreSelectedCut();
      return;
    case "join":
      actions.removeSceneBoundary(command.id);
      return;
    case "delete-word":
      actions.deleteWords([command.id]);
      actions.setSelectedWords([]);
      return;
    case "restore-word":
      actions.restoreWords([command.id]);
      actions.setSelectedWords([]);
      return;
    case "range-volume":
      actions.setRangeVolume(command.range, command.change);
      return;
    case "word-volume":
      actions.setWordsVolume([command.id], command.change);
      return;
    case "range-delete":
      actions.deleteTimeRange(command.range);
      return;
    case "range-restore":
      actions.restoreTimeRange(command.range);
      return;
    case "range-sound":
      actions.setTimeRangeVolume(command.change, command.range);
      return;
    case "range-pause":
      actions.addPauseAfterRange(command.seconds, command.range);
      return;
    case "duplicate":
      actions.duplicateTimeRange(command.range);
      return;
    case "copy-to-start":
      actions.copyTimeRangeToStart(command.range);
      return;
    case "move-to-start":
      actions.moveTimeRangeToStart(command.range);
      return;
    case "speed":
      actions.setTimeRangeSpeed(command.rate, command.range);
      return;
    case "play":
      actions.playWindowed(command.window);
      return;
    case "add-marker":
      actions.addMarker(command.anchor);
      return;
    case "rename-marker":
      actions.editMarkerName(command.id);
      return;
    case "delete-marker":
      actions.removeMarker(command.id);
      return;
  }
}

/** What the playhead shortcuts read. */
export interface PlayheadState {
  words: readonly Word[];
  clips: readonly ClipSegment[];
  pauses: readonly PlacedInsertion[];
  currentTime: number;
  /** The pause the playhead is in, if any. */
  insertPlayhead: { id: number } | null;
}

/**
 * The edit a playhead shortcut makes: P adds a pause at the playhead (between
 * words; inside a pause, it lengthens that one), Q and W trim the clip under
 * the playhead's start or end to it. Null when it has nothing to act on.
 */
export function playheadCommand(key: "p" | "q" | "w", s: PlayheadState): TimelineCommand | null {
  if (key === "p") {
    const inside = s.insertPlayhead ? s.pauses.find((p) => p.id === s.insertPlayhead!.id) : undefined;
    const at = inside ? inside.at : pausePointNear(s.currentTime, s.words);
    return { type: "add-pause", at, seconds: DEFAULT_PAUSE_S };
  }
  if (s.insertPlayhead) return null;
  const t = s.currentTime;
  const clip = s.clips.find((c) => t > c.start + MIN_CLIP_DURATION && t < c.end - MIN_CLIP_DURATION);
  if (!clip) return null;
  return key === "q"
    ? { type: "trim", edge: "in", from: clip.start, to: t }
    : { type: "trim", edge: "out", from: clip.end, to: t };
}
