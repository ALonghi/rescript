/**
 * The range slice of the editor store: the speed set on stretches of the
 * recording (lib/speed.ts), and the commands a range of the timeline can be
 * given (lib/rangeOps.ts) — on the selected range, or one passed in (a clip,
 * the context menu's target). Each is one named undo step; the selection
 * follows (a duplicate or moved section is selected afterwards).
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import type { VolumeChange } from "../audio/regions";
import {
  copyRangeToStart,
  deleteRange,
  duplicateRange,
  moveRange,
  moveRangeToStart,
  pauseAfterRange,
  rangeSound,
  rangeSpeed,
  rangeVolume,
  restoreRange,
  type RangeEdit,
} from "../rangeOps";
import { normalizeSpeedRegions } from "../speed";
import type { TrackRange } from "../trackRange";
import type { SpeedRegion } from "../types";
import { volumeLabel } from "./audioSlice";
import { commitEdit, type EditLabel } from "./history";

export interface RangeSlice {
  /** Speed set on stretches of the recording. Part of undo history, saved. */
  speedRegions: SpeedRegion[];
  nextSpeedRegionId: number;
  /** Cut the range (the selection by default): its media, pauses and copies. */
  deleteTimeRange: (range?: TrackRange) => boolean;
  /** Bring back what's cut inside the range. */
  restoreTimeRange: (range?: TrackRange) => boolean;
  /** Volume, mute or bleep over the range (copies sound like their source). */
  setTimeRangeVolume: (change: VolumeChange, range?: TrackRange) => boolean;
  /** A pause right after the range. */
  addPauseAfterRange: (seconds?: number, range?: TrackRange) => boolean;
  /** What the range plays, played again right after it; the copy is selected. */
  duplicateTimeRange: (range?: TrackRange) => boolean;
  /** What the range plays, played at track second `target` instead; selected there. */
  moveTimeRange: (target: number, range?: TrackRange) => boolean;
  /** What the range plays, also played first (a teaser). */
  copyTimeRangeToStart: (range?: TrackRange) => boolean;
  /** What the range plays, played first instead. */
  moveTimeRangeToStart: (range?: TrackRange) => boolean;
  /** Play the range at `rate` (1: as recorded). */
  setTimeRangeSpeed: (rate: number, range?: TrackRange) => boolean;
}

/** The slice's state for a fresh project (spread by `loadVideo`, `setWords`, `reset`). */
export const RANGE_INITIAL: Pick<RangeSlice, "speedRegions" | "nextSpeedRegionId"> = {
  speedRegions: [],
  nextSpeedRegionId: 1,
};

/** The slice's state for a project opened from the library (older saves have no speed). */
export function rangeStateFromProject(record: { speedRegions?: unknown }): typeof RANGE_INITIAL {
  const speedRegions = normalizeSpeedRegions(record.speedRegions);
  return { speedRegions, nextSpeedRegionId: speedRegions.reduce((m, r) => Math.max(m, r.id), 0) + 1 };
}

/** `onChange` runs after every edit (the store passes its autosave scheduler). */
export function createRangeSlice(onChange: () => void): StateCreator<EditorState, [], [], RangeSlice> {
  return (set, get) => {
    /**
     * Run `op` on `range` (else the selection) and apply what it changes as
     * one step called `label` — or, for a command whose name depends on what
     * it finds there (an unmute), what `label(state, range)` says — with the
     * markers and the playhead inside the pauses and copies it changes
     * carried where it says.
     */
    const run = (
      label: EditLabel | ((s: EditorState, r: TrackRange) => EditLabel),
      range: TrackRange | undefined,
      op: (s: EditorState, r: TrackRange) => RangeEdit | null
    ) => {
      const s = get();
      const target = range ?? s.timeRange;
      if (!target) return false;
      const edit = op(s, target);
      if (!edit) return false;
      const { select, carry, ...changes } = edit;
      const name = typeof label === "function" ? label(s, target) : label;
      set(commitEdit(s, { ...changes, selectedClipIndex: null, selectedCutIndex: null, selectedInsertionId: null }, name, carry));
      if (select !== undefined) get().setTimeRange(select);
      onChange();
      return true;
    };
    return {
      ...RANGE_INITIAL,
      deleteTimeRange: (range) => run("history.deleteRange", range, deleteRange),
      restoreTimeRange: (range) => run("history.restore", range, restoreRange),
      // Named as on words: Unmute when it takes a mute off what the range sounds like.
      setTimeRangeVolume: (change, range) =>
        run(
          (s, r) => volumeLabel(change, s.volumeRegions, rangeSound(s, r)),
          range,
          (s, r) => rangeVolume(s, r, change)
        ),
      addPauseAfterRange: (seconds, range) => run("history.addPause", range, (s, r) => pauseAfterRange(s, r, seconds)),
      duplicateTimeRange: (range) => run("history.duplicate", range, duplicateRange),
      moveTimeRange: (target, range) => run("history.move", range, (s, r) => moveRange(s, r, target)),
      copyTimeRangeToStart: (range) => run("history.copyToStart", range, copyRangeToStart),
      moveTimeRangeToStart: (range) => run("history.moveToStart", range, moveRangeToStart),
      setTimeRangeSpeed: (rate, range) => run("history.speed", range, (s, r) => rangeSpeed(s, r, rate)),
    };
  };
}
