/**
 * What the audio tools derive from the editor's state — the leveling curve,
 * the composed gain curve, the loudness readout, suggestions and the export
 * request — memoised so components can select them straight from the store
 * (`useEditorStore(selectGainCurve)`) and get the same object back until an
 * input changes. Preview, the readout and export all go through here, which
 * is what keeps them applying the same gain.
 *
 * Each selector caches its last inputs by identity. The expensive part,
 * leveling at full strength (a few hundred ms an hour of media), only reruns
 * when the analysis or the words' timing changes — not when words are cut,
 * since cut speech never plays. The amount slider scales its breakpoints
 * (leveling is linear in the amount), and a volume change only recomposes the
 * curve: both take milliseconds.
 */
import { getCutRanges, getKeepRanges } from "../edits";
import type { ManualCut, TimeRange, Word } from "../types";
import type { AudioAnalysis } from "./analysis";
import { downmixLoudnessOffsetDb, type ChannelStats } from "./channelScan";
import {
  composeGainCurve,
  levelingPoints,
  type GainCurve,
  type LevelingCurve,
  type LevelingPoints,
} from "./envelope";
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
  /** The source's per-channel scan (lib/audio/channelScan.ts), when the store has one. */
  channelStats?: ChannelStats[] | null;
  /** What the clean-up does to loudness beyond centring, measured on its preview render, when known. */
  cleanupLoudnessShiftDb?: number | null;
}

/** Cache the last call by argument identity. */
export function memoLast<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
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

type Speech = Array<{ start: number; end: number }>;

let lastSpeech: Speech | null = null;

/**
 * Where speech is, for the leveler: every word's span, cut ones included
 * (cutting a word doesn't move anyone's voice, so it mustn't re-level).
 * Returns the previous array when the spans are unchanged, which is what
 * keeps the leveling cached through cuts and restores. Null without a
 * transcript.
 */
const speechOf = memoLast((words: Word[]): Speech | null => {
  if (words.length === 0) return (lastSpeech = null);
  const prev = lastSpeech;
  if (
    prev &&
    prev.length === words.length &&
    words.every((w, i) => w.start === prev[i].start && w.end === prev[i].end)
  ) {
    return prev;
  }
  return (lastSpeech = words.map((w) => ({ start: w.start, end: w.end })));
});

/** Leveling at full strength: what the amount scales, and what suggestions are judged on. */
const fullLevelingOf = memoLast((analysis: AudioAnalysis | null, speech: Speech | null) => {
  if (!analysis) return null;
  const gainsDb = levelingGains({ power: analysis.speechPower, hopS: analysis.hopS, speech, amount: 1 });
  return gainsDb ? { gainsDb, hopS: analysis.hopS } : null;
});

function fullLeveling(s: AudioStateView): LevelingCurve | null {
  return fullLevelingOf(s.audioAnalysis, speechOf(s.words));
}

const scaledLevelingOf = memoLast(
  (full: LevelingCurve | null, amount: number): LevelingCurve | null =>
    full ? { gainsDb: full.gainsDb.map((g) => g * amount), hopS: full.hopS } : null
);

/** The leveling curve in force, per hop (null when leveling is off or has nothing to work with). */
export function selectLeveling(s: AudioStateView): LevelingCurve | null {
  if (!s.audioSettings.leveling.enabled) return null;
  return scaledLevelingOf(fullLeveling(s), s.audioSettings.leveling.amount);
}

const fullPointsOf = memoLast((full: LevelingCurve | null) => (full ? levelingPoints(full) : null));

const scaledPointsOf = memoLast(
  (points: LevelingPoints | null, amount: number): LevelingPoints | null =>
    points ? { times: points.times, gainsDb: points.gainsDb.map((g) => g * amount) } : null
);

const curveOf = memoLast((leveling: LevelingPoints | null, regions: VolumeRegion[]) =>
  composeGainCurve({ leveling, regions })
);

/**
 * The gain curve preview and export apply: leveling × selection volume,
 * mutes included. Null when it changes nothing.
 */
export function selectGainCurve(s: AudioStateView): GainCurve | null {
  const { enabled, amount } = s.audioSettings.leveling;
  const points = enabled ? scaledPointsOf(fullPointsOf(fullLeveling(s)), amount) : null;
  return curveOf(points, s.volumeRegions);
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
  const estimate = estimateOf(s.audioAnalysis, selectKeepRanges(s), selectGainCurve(s));
  // The downmix the estimate reads under-reads a one-sided recording, and
  // leaves out clarity's EQ and compression (measured on the preview render).
  const offset = downmixLoudnessOffsetDb(s.channelStats ?? null, s.audioSettings.cleanup.centre);
  const current = estimate === null ? null : estimate + offset + (s.cleanupLoudnessShiftDb ?? 0);
  return readoutOf(current, loudnessTargetLufs(s.audioSettings.loudnessTarget));
}

const passagesOf = memoLast((leveling: LevelingCurve | null) =>
  leveling ? levelingPassages(leveling) : []
);

/** Stretches the leveler is lifting or lowering right now, for the editor to show. */
export function selectLevelingPassages(s: AudioStateView): LevelingPassage[] {
  return passagesOf(selectLeveling(s));
}

const fullPassagesOf = memoLast((full: LevelingCurve | null) => (full ? levelingPassages(full) : []));

/**
 * Full-strength passages the edit still plays at least 0.3 s of. Leveling
 * counts cut words as speech (so cutting doesn't re-level), which means a
 * quiet passage can sit entirely inside a cut — it mustn't be suggested.
 */
const keptPassagesOf = memoLast((passages: LevelingPassage[], keep: TimeRange[]) =>
  passages.filter((p) => {
    let kept = 0;
    for (const r of keep) kept += Math.max(0, Math.min(p.end, r.end) - Math.max(p.start, r.start));
    return kept >= 0.3;
  })
);

const suggestionsOf = memoLast(
  (
    passages: LevelingPassage[],
    estimateLufs: number | null,
    settings: AudioSettings,
    mediaKind: AudioStateView["mediaKind"]
  ): AudioSuggestion[] =>
    audioSuggestions({ settings, mediaKind, fullLevelingPassages: passages, estimateLufs })
);

/** What to offer the user next (see lib/audio/suggestions.ts). */
export function selectAudioSuggestions(s: AudioStateView): AudioSuggestion[] {
  return suggestionsOf(
    keptPassagesOf(fullPassagesOf(fullLeveling(s)), selectKeepRanges(s)),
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
