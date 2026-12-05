/**
 * What the timeline's context menu and shortcuts do, as commands: plain data
 * a menu entry carries, carried out through the store's actions by
 * `runTimelineCommand`. And the edit a playhead shortcut makes
 * (`playheadCommand`; S's on its own, `splitCommand`, which the Split button
 * asks too), and what a change to a range's sound acts on (`soundTarget`).
 * ./timelineMenu.ts decides which commands a target offers;
 * components/timeline/clipActions.ts runs the keyboard's.
 */
import { selectionSpans, type VolumeChange } from "@/lib/audio/regions";
import type { TrackClock } from "@/lib/clocks";
import { canSplitAt, MIN_CLIP_DURATION } from "@/lib/edits";
import { DEFAULT_PAUSE_S, pausePointNear, type PlacedInsertion } from "@/lib/insertions";
import { canSplitInsertion } from "@/lib/insertionSplit";
import type { PlayWindow } from "@/lib/sequencePlayback";
import type { MarkerAnchor } from "@/lib/store/markersSlice";
import { rangeParts, rangeSoundSpans, rangeTrack, wordsCovered, type TrackRange } from "@/lib/trackRange";
import type { ClipSegment, SceneBoundary, TimeRange, Word } from "@/lib/types";

export type TimelineCommand =
  | { type: "split"; at: number }
  /** Split pause or copy `id` `offset` seconds into it (lib/insertionSplit.ts). */
  | { type: "split-insertion"; id: number; offset: number }
  /** Join a split pause's or copy's halves back. */
  | { type: "join-insertions"; first: number; second: number }
  /** `into`: the pause to lengthen, when the one there is (the half of a split one the playhead is in). */
  | { type: "add-pause"; at: number; seconds: number; into?: number }
  | { type: "pause-length"; id: number; seconds: number }
  | { type: "delete-pause"; id: number }
  | { type: "trim"; edge: "in" | "out"; from: number; to: number }
  | { type: "delete-clip"; index: number }
  | { type: "restore-cut"; index: number }
  | { type: "join"; id: number }
  | { type: "delete-word"; id: number }
  | { type: "restore-word"; id: number }
  /** Selected words' volume, padded into the pauses around them (`setWordsVolume`). */
  | { type: "words-volume"; ids: number[]; change: VolumeChange }
  /** A range of the track (the selection, a clip, a copy): lib/rangeOps.ts. */
  | { type: "range-delete"; range: TrackRange }
  | { type: "range-restore"; range: TrackRange }
  /** `clip`: the selected clip the range is, which stays selected (a volume change changes no clip). */
  | { type: "range-sound"; range: TrackRange; change: VolumeChange; clip?: number }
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
  splitInsertion: (id: number, offset: number) => boolean;
  joinInsertions: (first: number, second: number) => boolean;
  addPause: (at: number, seconds?: number, into?: number) => number | null;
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
    case "split-insertion":
      actions.splitInsertion(command.id, command.offset);
      return;
    case "join-insertions":
      actions.joinInsertions(command.first, command.second);
      return;
    case "add-pause":
      actions.addPause(command.at, command.seconds, command.into);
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
    case "words-volume":
      actions.setWordsVolume(command.ids, command.change);
      return;
    case "range-delete":
      actions.deleteTimeRange(command.range);
      return;
    case "range-restore":
      actions.restoreTimeRange(command.range);
      return;
    case "range-sound":
      actions.setTimeRangeVolume(command.change, command.range);
      // A range's commands let go of the selection; a clip whose sound changed is still that clip.
      if (command.clip !== undefined) actions.setSelectedClipIndex(command.clip);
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
  /** Cut ranges and splits, which S doesn't split on, and the media's length. */
  cuts: readonly TimeRange[];
  sceneBoundaries: readonly SceneBoundary[];
  duration: number;
  /** The media's time; inside a pause, its point, inside a copy, the source second it shows. */
  currentTime: number;
  /** The pause or copy the playhead is in (and how far in), if any. */
  insertPlayhead: { id: number; offset: number } | null;
}

/** What S reads (a `PlayheadState`, which is all it takes, or just these). */
export type SplitState = Pick<PlayheadState, "pauses" | "cuts" | "sceneBoundaries" | "duration" | "currentTime" | "insertPlayhead">;

/**
 * S: split the clip at the playhead, or inside a pause or a copy, that one
 * where the playhead is in it (lib/insertionSplit.ts). Null with nothing to
 * split there: on a cut, a split, an end, or too near a pause's or copy's
 * ends for both halves to be long enough.
 */
export function splitCommand(s: SplitState): TimelineCommand | null {
  const inside = s.insertPlayhead;
  if (inside) {
    const i = s.pauses.find((p) => p.id === inside.id);
    return i && canSplitInsertion(i, inside.offset) ? { type: "split-insertion", id: i.id, offset: inside.offset } : null;
  }
  const t = s.currentTime;
  return canSplitAt(t, s.duration, s.cuts as TimeRange[], s.sceneBoundaries as SceneBoundary[]) ? { type: "split", at: t } : null;
}

/**
 * The edit a playhead shortcut makes: S splits the clip at the playhead
 * (`splitCommand`), P adds a pause there (between words; inside a pause, it
 * lengthens that one), Q and W trim the clip under the playhead's start or
 * end to it. Null when it has nothing to act on. Inside a pause or a copy
 * there's no clip to trim: `currentTime` is then the pause's point or the
 * copy's source, which is somewhere else in the edit.
 */
export function playheadCommand(key: "s" | "p" | "q" | "w", s: PlayheadState): TimelineCommand | null {
  if (key === "s") return splitCommand(s);
  if (key === "p") {
    const inside = s.insertPlayhead ? s.pauses.find((p) => p.id === s.insertPlayhead!.id) : undefined;
    const at = inside ? inside.at : pausePointNear(s.currentTime, s.words);
    // In a pause it's that one that grows, not the first at its point (a split one's other half).
    return { type: "add-pause", at, seconds: DEFAULT_PAUSE_S, ...(inside?.fill.kind === "pause" ? { into: inside.id } : {}) };
  }
  if (s.insertPlayhead) return null;
  const t = s.currentTime;
  const clip = s.clips.find((c) => t > c.start + MIN_CLIP_DURATION && t < c.end - MIN_CLIP_DURATION);
  if (!clip) return null;
  return key === "q"
    ? { type: "trim", edge: "in", from: clip.start, to: t }
    : { type: "trim", edge: "out", from: clip.end, to: t };
}

/** What a change to a range's sound acts on: the stretches of the recording it covers (what its level reads), and the command that sets a level there. */
export interface SoundTarget {
  spans: TimeRange[];
  set: (change: VolumeChange) => TimelineCommand;
}

/**
 * The sound of `range`, as ⇧M / ⇧B and the context menu's volume, Mute and
 * Bleep change it, so the keys the menu shows do what its entries do:
 * - words selected (a range marked `words`: in the transcript, or on the
 *   timeline's word lane) are their words, padded into the pauses around
 *   them as the transcript's own volume does (`selectionSpans`), so a word
 *   muted either way comes back in full either way, its breath with it;
 * - any other range (a clip, a copy, a stretch of the track) is its media
 *   and what the copies in it play, each from its source (`rangeSoundSpans`);
 *   the range of clip `clip`, selected, stays selected.
 * Null when it holds no sound (only pauses).
 */
export function soundTarget(
  s: { words: readonly Word[]; duration: number; clock: TrackClock },
  range: TrackRange,
  clip: number | null = null
): SoundTarget | null {
  const span = rangeTrack(s.clock, range);
  if (!span) return null;
  const parts = rangeParts(s.clock, span.start, span.end);
  if (range.words) {
    const ids = wordsCovered(s.words, parts.base);
    const spans = selectionSpans(s.words, ids, s.duration);
    if (spans.length > 0) return { spans, set: (change) => ({ type: "words-volume", ids, change }) };
  }
  const spans = rangeSoundSpans(parts);
  const kept = clip !== null ? { clip } : {};
  return spans.length > 0 ? { spans, set: (change) => ({ type: "range-sound", range, change, ...kept }) } : null;
}

/**
 * Mute, or Bleep (`bleep`), as a toggle: `on` when the sound is muted (or
 * bleeped) through and through, and then `change` brings it back; else
 * `change` mutes (bleeps) all of it.
 */
export function soundToggle(level: VolumeChange & { mixed: boolean }, bleep: boolean): { on: boolean; change: VolumeChange } {
  const on = level.muted && !level.mixed && !!level.bleep === bleep;
  return { on, change: on ? { gainDb: 0, muted: false } : { gainDb: 0, muted: true, ...(bleep ? { bleep: true } : {}) } };
}
