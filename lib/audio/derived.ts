/**
 * What the audio tools derive from the editor's state — the leveling curve,
 * the composed gain curve, the loudness readout, suggestions and the export
 * request — memoised so components can select them straight from the store
 * (`useEditorStore(selectGainCurve)`) and get the same object back until an
 * input changes. Preview, the readout and export all go through here, which
 * is what keeps them applying the same gain.
 *
 * Each selector caches its last inputs by identity. Leveling only reruns when
 * the analysis, the kept words or the amount change (a few ms an hour of
 * media); a volume change only recomposes the curve.
 */
import { getCutRanges, getKeepRanges } from "../edits";
import type { ManualCut, TimeRange, Word } from "../types";
import type { AudioAnalysis } from "./analysis";
import { composeGainCurve, type GainCurve, type LevelingCurve } from "./envelope";
import type { AudioRequest } from "./exportGraph";
import { levelingGains, levelingPassages, type LevelingPassage } from "./leveler";
import { estimateEditLoudness } from "./loudness";
import type { VolumeRegion } from "./regions";
import { loudnessTargetLufs, type AudioSettings } from "./settings";
import { audioSuggestions, type AudioSuggestion } from "./suggestions";

/** The slice of editor state these read (structurally `EditorState`). */
export interface AudioStateView {
  audioAnalysis: AudioAnalysis | null;
  audioSettings: AudioSettings;
  volumeRegions: VolumeRegion[];
  words: Word[];
  manualCuts: ManualCut[];
  duration: number;
  mediaKind: "audio" | "video" | null;
}

/** Cache the last call by argument identity. */
function memoLast<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  let lastArgs: A | null = null;
  let lastResult: R;
  return (...args: A) => {
    if (lastArgs && args.length === lastArgs.length && args.every((a, i) => a === lastArgs![i])) {
      return lastResult;
    }
    lastResult = fn(...args);
    lastArgs = args;
    return lastResult;
  };
}

/** Where the kept words are: what the leveler treats as speech. Null without a transcript. */
const speechOf = memoLast((words: Word[]) =>
  words.length === 0
    ? null
    : words.filter((w) => !w.deleted).map((w) => ({ start: w.start, end: w.end }))
);

const levelingOf = memoLast(
  (
    analysis: AudioAnalysis | null,
    speech: Array<{ start: number; end: number }> | null,
    amount: number
  ): LevelingCurve | null => {
    if (!analysis) return null;
    const gainsDb = levelingGains({ power: analysis.speechPower, hopS: analysis.hopS, speech, amount });
    return gainsDb ? { gainsDb, hopS: analysis.hopS } : null;
  }
);

/** The leveling curve in force (null when leveling is off or has nothing to work with). */
export function selectLeveling(s: AudioStateView): LevelingCurve | null {
  if (!s.audioSettings.leveling.enabled) return null;
  return levelingOf(s.audioAnalysis, speechOf(s.words), s.audioSettings.leveling.amount);
}

/** Leveling at full strength, whatever the settings: what suggestions are judged on. */
const fullLevelingOf = memoLast((analysis: AudioAnalysis | null, speech: Array<{ start: number; end: number }> | null) => {
  if (!analysis) return null;
  const gainsDb = levelingGains({ power: analysis.speechPower, hopS: analysis.hopS, speech, amount: 1 });
  return gainsDb ? { gainsDb, hopS: analysis.hopS } : null;
});

const curveOf = memoLast((leveling: LevelingCurve | null, regions: VolumeRegion[]) =>
  composeGainCurve({ leveling, regions })
);

/**
 * The gain curve preview and export apply: leveling × selection volume,
 * mutes included. Null when it changes nothing.
 */
export function selectGainCurve(s: AudioStateView): GainCurve | null {
  return curveOf(selectLeveling(s), s.volumeRegions);
}

const keepRangesOf = memoLast((words: Word[], manualCuts: ManualCut[], duration: number) =>
  duration > 0 ? getKeepRanges(getCutRanges(words, duration, manualCuts), duration) : []
);

export function selectKeepRanges(s: AudioStateView): TimeRange[] {
  return keepRangesOf(s.words, s.manualCuts, s.duration);
}

const estimateOf = memoLast(
  (analysis: AudioAnalysis | null, keep: TimeRange[], curve: GainCurve | null) =>
    analysis ? estimateEditLoudness(analysis.loudnessPower, analysis.hopS, keep, curve) : null
);

/** Loudness readout for the editor and the export dialog. */
export interface LoudnessReadout {
  /** Estimated integrated loudness of the edit with its gain curve, LUFS (null: silent or unknown). */
  currentLufs: number | null;
  /** The chosen target, LUFS, or null when off. */
  targetLufs: number | null;
  /** What the export's static gain will change it by, approximately, in dB. */
  changeDb: number | null;
}

const readoutOf = memoLast((currentLufs: number | null, targetLufs: number | null): LoudnessReadout => ({
  currentLufs,
  targetLufs,
  changeDb: currentLufs !== null && targetLufs !== null ? targetLufs - currentLufs : null,
}));

export function selectLoudness(s: AudioStateView): LoudnessReadout {
  const current = estimateOf(s.audioAnalysis, selectKeepRanges(s), selectGainCurve(s));
  return readoutOf(current, loudnessTargetLufs(s.audioSettings.loudnessTarget));
}

const passagesOf = memoLast((leveling: LevelingCurve | null) =>
  leveling ? levelingPassages(leveling) : []
);

/** Stretches the leveler is lifting or lowering right now, for the editor to show. */
export function selectLevelingPassages(s: AudioStateView): LevelingPassage[] {
  return passagesOf(selectLeveling(s));
}

const suggestionsOf = memoLast(
  (
    full: LevelingCurve | null,
    estimateLufs: number | null,
    settings: AudioSettings,
    mediaKind: AudioStateView["mediaKind"]
  ): AudioSuggestion[] =>
    audioSuggestions({
      settings,
      mediaKind,
      fullLevelingPassages: full ? levelingPassages(full) : [],
      estimateLufs,
    })
);

/** What to offer the user next (see lib/audio/suggestions.ts). */
export function selectAudioSuggestions(s: AudioStateView): AudioSuggestion[] {
  return suggestionsOf(
    fullLevelingOf(s.audioAnalysis, speechOf(s.words)),
    selectLoudness(s).currentLufs,
    s.audioSettings,
    s.mediaKind
  );
}

/** What the export should do to the audio; undefined for plain cuts (fades only). */
export function exportAudioRequest(s: AudioStateView): AudioRequest | undefined {
  const curve = selectGainCurve(s);
  const target = loudnessTargetLufs(s.audioSettings.loudnessTarget);
  if (!curve && target === null) return undefined;
  return {
    duration: s.duration,
    ...(curve ? { curve } : {}),
    ...(target !== null ? { loudnessTarget: target } : {}),
  };
}
