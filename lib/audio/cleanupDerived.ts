/**
 * What the clean-up tools derive from the editor's state — the background
 * measured in the pauses, a one-sided recording, the clean-up request, the
 * room-tone and bleep curves, the audio check, and the export request —
 * memoised like lib/audio/derived.ts, so components select them straight
 * from the store and preview, readout and export all see the same objects.
 */
import { audioCheck, type AudioCheckItem } from "./audioCheck";
import { detectOneSided, type ChannelStats, type OneSided } from "./channelScan";
import { cleanupRequest, type CleanupRequest } from "./cleanupGraph";
import {
  exportAudioRequest,
  memoLast,
  selectLeveling,
  selectLoudness,
  type AudioStateView,
} from "./derived";
import { composeGainCurve, gainAt, levelingPoints, type GainCurve, type LevelingCurve } from "./envelope";
import type { AudioRequest } from "./exportGraph";
import { fillCurves, type FillCurves } from "./muteFill";
import { measurePauseNoise, type PauseNoise } from "./pauseNoise";
import type { VolumeRegion } from "./regions";
import type { CleanupSettings } from "./cleanupSettings";
import type { Insertion, Word } from "../types";

/** The slice of editor state these read (structurally `EditorState`). */
export interface CleanupStateView extends AudioStateView {
  /** Per-channel scan taken during extraction; null until then. */
  channelStats: ChannelStats[] | null;
  /** Pauses and copies added to the edit (lib/insertions.ts); the pauses play room tone. */
  insertions?: Insertion[];
}

const hasPausesOf = memoLast((insertions: Insertion[] | undefined) => (insertions ?? []).some((i) => i.fill.kind === "pause"));

/** Whether the edit has pauses: copies play the recording's own sound, and need no room tone. */
function hasPauses(s: CleanupStateView): boolean {
  return hasPausesOf(s.insertions);
}

const pauseNoiseOf = memoLast(
  (words: Word[], analysis: AudioStateView["audioAnalysis"], duration: number): PauseNoise | null =>
    analysis && words.length > 0
      ? measurePauseNoise(words, duration, { power: analysis.speechPower, hopS: analysis.hopS })
      : null
);

/**
 * The analysis is of the mono downmix, which halves a one-sided recording's
 * live channel (-6.02 dB). The denoiser, the compressor and the bleep work on
 * that channel's own level, so its measurements are put back there.
 */
const ONE_SIDED_DOWNMIX_DB = 20 * Math.log10(2);

const pauseNoiseForChannels = memoLast((noise: PauseNoise | null, oneSided: OneSided | null): PauseNoise | null => {
  if (!noise || !oneSided) return noise;
  const up = (db: number | null) => (db === null ? null : db + ONE_SIDED_DOWNMIX_DB);
  return {
    ...noise,
    sample: noise.sample ? { ...noise.sample, levelDb: noise.sample.levelDb + ONE_SIDED_DOWNMIX_DB } : null,
    noiseFloorDb: up(noise.noiseFloorDb),
    speechLevelDb: up(noise.speechLevelDb),
  };
});

/**
 * The background, measured in the transcript's pauses, at the level of the
 * channel the voice is on; null before there's a transcript.
 */
export function selectPauseNoise(s: CleanupStateView): PauseNoise | null {
  return pauseNoiseForChannels(pauseNoiseOf(s.words, s.audioAnalysis, s.duration), selectOneSided(s));
}

const oneSidedOf = memoLast((stats: ChannelStats[] | null) => detectOneSided(stats));

/** A stereo recording with the voice on one side, or null. */
export function selectOneSided(s: CleanupStateView): OneSided | null {
  return oneSidedOf(s.channelStats);
}

/**
 * Whether mutes play room tone: asked for (the mute fill), a pause in the
 * recording to loop, and something muted.
 */
function mutesPlayRoomTone(settings: CleanupSettings, regions: VolumeRegion[], noise: PauseNoise | null): boolean {
  return settings.muteFill === "roomTone" && !!noise?.sample && regions.some((r) => r.muted);
}

/**
 * Whether the pauses added to the edit play room tone: always, when the
 * recording has a pause to loop. A pause is time added to the edit, never
 * something taken out of it, so the mute fill (which chooses what replaces
 * removed sound) doesn't apply; silence only when there's no sample.
 */
function pausesHaveRoomTone(noise: PauseNoise | null, pauses: boolean): boolean {
  return pauses && !!noise?.sample;
}

const requestOf = memoLast(
  (
    settings: CleanupSettings,
    oneSided: OneSided | null,
    noise: PauseNoise | null,
    regions: VolumeRegion[],
    pauses: boolean
  ): CleanupRequest | null => {
    const request = cleanupRequest(settings, { oneSidedLive: oneSided?.live ?? null, pauseNoise: noise }) ?? {};
    // Room tone loops the same pause the denoiser learns from.
    const tone = mutesPlayRoomTone(settings, regions, noise) || pausesHaveRoomTone(noise, pauses);
    if (tone && !request.sample) {
      request.sample = { start: noise!.sample!.start, end: noise!.sample!.end };
    }
    return Object.keys(request).length > 0 ? request : null;
  }
);

/** The clean-up the export (and the preview render) applies; null for none. */
export function selectCleanupRequest(s: CleanupStateView): CleanupRequest | null {
  return requestOf(s.audioSettings.cleanup, selectOneSided(s), selectPauseNoise(s), s.volumeRegions, hasPauses(s));
}

/**
 * The part of the request that changes the sound of the recording itself —
 * what the preview has to render. Null when playback can use the media as is.
 */
const renderedOf = memoLast((request: CleanupRequest | null): CleanupRequest | null => {
  if (!request || (request.centreFrom === undefined && !request.denoise && !request.clarity)) return null;
  const { sample, ...rest } = request;
  return request.denoise && sample ? { ...rest, sample } : rest;
});

export function selectRenderedCleanup(s: CleanupStateView): CleanupRequest | null {
  return renderedOf(selectCleanupRequest(s));
}

const levelingGainOf = memoLast((leveling: LevelingCurve | null) =>
  leveling ? composeGainCurve({ leveling: levelingPoints(leveling), regions: [] }) : null
);

const fillOf = memoLast(
  (
    regions: VolumeRegion[],
    leveling: GainCurve | null,
    settings: CleanupSettings,
    noise: PauseNoise | null
  ): FillCurves =>
    fillCurves({
      regions,
      leveling,
      roomTone: mutesPlayRoomTone(settings, regions, noise),
      speechLevelDb: noise?.speechLevelDb ?? null,
    })
);

/** Room-tone and bleep level curves over the muted spans. */
export function selectFillCurves(s: CleanupStateView): FillCurves {
  return fillOf(
    s.volumeRegions,
    levelingGainOf(selectLeveling(s)),
    s.audioSettings.cleanup,
    selectPauseNoise(s)
  );
}

const pauseToneOf = memoLast((leveling: GainCurve | null, on: boolean) =>
  on ? (point: number): number | null => gainAt(leveling, point) : (): number | null => null
);

/**
 * The room-tone level a pause added at `point` plays at: its neighbours'
 * leveling, as a mute's room tone does. Null when pauses are silence (there's
 * no pause in the recording to loop); the mute fill doesn't decide it.
 */
export function selectPauseTone(s: CleanupStateView): (point: number) => number | null {
  return pauseToneOf(levelingGainOf(selectLeveling(s)), pausesPlayRoomTone(s));
}

/** Whether the pauses added to the edit play room tone (else they're silence). */
export function pausesPlayRoomTone(s: CleanupStateView): boolean {
  return pausesHaveRoomTone(selectPauseNoise(s), hasPauses(s));
}

const checkOf = memoLast(
  (
    channels: ChannelStats[] | null,
    noise: PauseNoise | null,
    lufs: number | null,
    settings: AudioStateView["audioSettings"]
  ): AudioCheckItem[] =>
    audioCheck({
      channels,
      pauseNoise: noise,
      loudnessLufs: lufs,
      cleanup: settings.cleanup,
      loudnessTargetOn: settings.loudnessTarget !== "off",
    })
);

/** The audio check (lib/audio/audioCheck.ts). */
export function selectAudioCheck(s: CleanupStateView): AudioCheckItem[] {
  return checkOf(s.channelStats, selectPauseNoise(s), selectLoudness(s).currentLufs, s.audioSettings);
}

/**
 * What the export should do to the audio: leveling, selection volume and the
 * loudness target (`exportAudioRequest`), plus clean-up and mute fill.
 * Undefined for plain cuts.
 */
export function exportAudioRequestWithCleanup(s: CleanupStateView): AudioRequest | undefined {
  const base = exportAudioRequest(s);
  const cleanup = selectCleanupRequest(s);
  const { roomTone, bleep } = selectFillCurves(s);
  if (!cleanup && !roomTone && !bleep) return base;
  return {
    ...(base ?? { duration: s.duration }),
    ...(cleanup ? { cleanup } : {}),
    ...(roomTone || bleep ? { fill: { ...(roomTone ? { roomTone } : {}), ...(bleep ? { bleep } : {}) } } : {}),
  };
}
