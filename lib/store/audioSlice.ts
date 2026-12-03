/**
 * The audio tools' slice of the editor store: voice leveling and the loudness
 * target (project settings, saved but not undoable, like captions), volume on
 * selections (an edit: undoable, saved), and the analysis the leveler and the
 * loudness readout work from. Everything derived — curves, readouts,
 * suggestions — is in lib/audio/derived.ts.
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import { analyzeAudio, EXTRACTED_SAMPLE_RATE, type AudioAnalysis } from "../audio/analysis";
import {
  applyVolumeChange,
  normalizeVolumeRegions,
  sameRegions,
  selectionSpans,
  volumeOfSpans,
  type VolumeChange,
  type VolumeRegion,
} from "../audio/regions";
import {
  clampLevelingAmount,
  DEFAULT_AUDIO_SETTINGS,
  normalizeAudioSettings,
  type AudioSettings,
  type LoudnessTargetId,
} from "../audio/settings";
import type { AudioSuggestion } from "../audio/suggestions";
import type { TimeRange } from "../types";
import { commitEdit, type EditLabel } from "./history";

/**
 * What a volume change over `spans` of the recording is called in the undo
 * history, wherever it's made (words, the timeline's volume line, a range):
 * Mute or Bleep; Unmute when it takes the mute off what's muted there; else
 * Change Volume.
 */
export function volumeLabel(change: VolumeChange, regions: readonly VolumeRegion[], spans: readonly TimeRange[]): EditLabel {
  if (change.muted) return change.bleep ? "history.bleep" : "history.mute";
  return volumeOfSpans(regions, spans).muted ? "history.unmute" : "history.volume";
}

export interface AudioSlice {
  /** Leveling on/off and amount, loudness target. Saved with the project. */
  audioSettings: AudioSettings;
  /** Volume set on selections, mutes included. Part of undo history. */
  volumeRegions: VolumeRegion[];
  nextVolumeRegionId: number;
  /**
   * Power curves of the media's audio (lib/audio/analysis.ts), kept in place of
   * the PCM. Null until the audio has been extracted, or when there is none.
   */
  audioAnalysis: AudioAnalysis | null;

  setLevelingEnabled: (enabled: boolean) => void;
  /** 0–1. Cheap to call on every slider move. */
  setLevelingAmount: (amount: number) => void;
  setLoudnessTarget: (target: LoudnessTargetId) => void;
  /**
   * Set the volume of the words `wordIds` (one region per run of consecutive
   * words, reaching into the pauses around them). `{ gainDb: 0, muted: false }`
   * resets it. One undo step.
   */
  setWordsVolume: (wordIds: number[], change: VolumeChange) => void;
  /**
   * Set the volume over [start, end) of the media, splitting or replacing the
   * regions there as `setWordsVolume` does. For editing a change by its own
   * extent (the timeline does): the range outlives the region, so a drag that
   * passes through 0 dB, which removes the region, still lands where it
   * started. One undo step, or part of the open gesture's.
   */
  setRangeVolume: (range: { start: number; end: number }, change: VolumeChange) => void;
  /** Remove one region (back to unchanged volume there). One undo step. */
  removeVolumeRegion: (id: number) => void;
  /** Act on a suggestion from `selectAudioSuggestions`. */
  applyAudioSuggestion: (suggestion: AudioSuggestion) => void;
}

/** The slice's state for a fresh project (spread by `loadVideo` / `reset`). */
export const AUDIO_INITIAL: Pick<
  AudioSlice,
  "audioSettings" | "volumeRegions" | "nextVolumeRegionId" | "audioAnalysis"
> = {
  audioSettings: DEFAULT_AUDIO_SETTINGS,
  volumeRegions: [],
  nextVolumeRegionId: 1,
  audioAnalysis: null,
};

/** The slice's state for a project opened from the library (older saves have none). */
export function audioStateFromProject(record: {
  audio?: unknown;
  volumeRegions?: unknown;
}): typeof AUDIO_INITIAL {
  const volumeRegions = normalizeVolumeRegions(record.volumeRegions);
  return {
    audioSettings: normalizeAudioSettings(record.audio),
    volumeRegions,
    nextVolumeRegionId: volumeRegions.reduce((m, r) => Math.max(m, r.id), 0) + 1,
    audioAnalysis: null,
  };
}

/** The analysis of freshly extracted PCM (mono, `EXTRACTED_SAMPLE_RATE`). */
export function analysisOf(audio: Float32Array | null): AudioAnalysis | null {
  return audio && audio.length > 0 ? analyzeAudio(audio, EXTRACTED_SAMPLE_RATE) : null;
}

/**
 * `onChange` runs after every change (the store passes its autosave
 * scheduler), so audio choices are saved like any other project edit.
 */
export function createAudioSlice(
  onChange: () => void
): StateCreator<EditorState, [], [], AudioSlice> {
  const updateSettings = (
    get: () => EditorState,
    set: (partial: Partial<EditorState>) => void,
    next: AudioSettings
  ) => {
    const current = get().audioSettings;
    if (
      current.loudnessTarget === next.loudnessTarget &&
      current.leveling.enabled === next.leveling.enabled &&
      current.leveling.amount === next.leveling.amount
    ) {
      return;
    }
    set({ audioSettings: next });
    onChange();
  };

  const setRegions = (
    get: () => EditorState,
    set: (partial: Partial<EditorState>) => void,
    regions: VolumeRegion[],
    nextVolumeRegionId: number,
    label: EditLabel
  ) => {
    const s = get();
    if (regions === s.volumeRegions) return;
    // A drag that comes back to where it started ends on the very array it
    // started from, so the history drops its gesture as a no-op instead of
    // leaving an undo step that does nothing.
    const start = s.gestureActive ? s.past[s.past.length - 1]?.volumeRegions : undefined;
    const next = start && sameRegions(start, regions) ? start : regions;
    set(commitEdit(s, { volumeRegions: next, nextVolumeRegionId }, label));
    onChange();
  };

  return (set, get) => ({
    ...AUDIO_INITIAL,
    setLevelingEnabled: (enabled) => {
      const s = get().audioSettings;
      updateSettings(get, set, { ...s, leveling: { ...s.leveling, enabled } });
    },
    setLevelingAmount: (amount) => {
      const s = get().audioSettings;
      updateSettings(get, set, {
        ...s,
        leveling: { ...s.leveling, amount: clampLevelingAmount(amount) },
      });
    },
    setLoudnessTarget: (loudnessTarget) => {
      updateSettings(get, set, { ...get().audioSettings, loudnessTarget });
    },
    setWordsVolume: (wordIds, change) => {
      const s = get();
      const spans = selectionSpans(s.words, wordIds, s.duration);
      if (spans.length === 0) return;
      const next = applyVolumeChange(s.volumeRegions, spans, change, s.nextVolumeRegionId);
      setRegions(get, set, next.regions, next.nextId, volumeLabel(change, s.volumeRegions, spans));
    },
    setRangeVolume: ({ start, end }, change) => {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || !(end > start)) return;
      const s = get();
      const spans = [{ start, end }];
      const next = applyVolumeChange(s.volumeRegions, spans, change, s.nextVolumeRegionId);
      setRegions(get, set, next.regions, next.nextId, volumeLabel(change, s.volumeRegions, spans));
    },
    removeVolumeRegion: (id) => {
      const s = get();
      if (!s.volumeRegions.some((r) => r.id === id)) return;
      setRegions(get, set, s.volumeRegions.filter((r) => r.id !== id), s.nextVolumeRegionId, "history.resetVolume");
    },
    applyAudioSuggestion: (suggestion) => {
      if (suggestion.kind === "level-voice") get().setLevelingEnabled(true);
      else get().setLoudnessTarget(suggestion.target);
    },
  });
}
