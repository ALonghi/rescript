/**
 * The audio check: a read-out of the recording's health — loudness, clipping,
 * background noise, and whether it sits on one channel — where every finding
 * names the tool that fixes it and what to set it to, so the editor can offer
 * the fix in one click instead of explaining the numbers.
 *
 * Decided from what the editor already measured: the per-channel scan taken
 * during extraction (lib/audio/channelScan.ts), the background measured in the
 * transcript's pauses (lib/audio/pauseNoise.ts), and the edit's estimated
 * loudness (lib/audio/loudness.ts).
 */
import { detectOneSided, isClipped, type ChannelStats } from "./channelScan";
import type { CleanupSettings } from "./cleanupSettings";
import type { PauseNoise } from "./pauseNoise";

/** A tool a finding can switch on. */
export type AudioFix =
  | { tool: "centre" }
  | { tool: "denoise"; amount: number }
  | { tool: "loudnessTarget" };

export type CheckStatus =
  /** Nothing to do. */
  | "good"
  /** Worth fixing, and `fix` says how (or, without one, it can only be fixed when recording). */
  | "warn"
  /** Was worth fixing, and the fix is on. */
  | "fixed"
  /** Not enough to go on yet (no transcript, no audio). */
  | "unknown";

export type AudioCheckItem =
  | { id: "loudness"; status: CheckStatus; lufs: number | null; fix: AudioFix | null }
  | { id: "clipping"; status: CheckStatus; clippedChannels: number; fix: null }
  | {
      id: "noise";
      status: CheckStatus;
      /** Background level, dBFS. */
      noiseFloorDb: number | null;
      /** Typical speech over background, dB. */
      snrDb: number | null;
      /** The pauses are digital silence: an edited or gated recording. */
      digitalSilence: boolean;
      fix: AudioFix | null;
    }
  | { id: "channels"; status: CheckStatus; liveChannel: 0 | 1 | null; gapDb: number | null; fix: AudioFix | null };

/** Speech this far over the background sounds clean; below it the background is noticeable. */
export const CLEAN_SNR_DB = 40;
/** Below this, noise reduction at full strength. */
const NOISY_SNR_DB = 20;
/** An edit quieter than this needs turning up to hold its own next to other media. */
const QUIET_LUFS = -24;
/** Louder than this is already squashed, or about to clip. */
const LOUD_LUFS = -9;

export interface AudioCheckInput {
  channels: readonly ChannelStats[] | null;
  pauseNoise: PauseNoise | null;
  /** The edit's estimated loudness, LUFS; null when unknown. */
  loudnessLufs: number | null;
  cleanup: CleanupSettings;
  /** Whether an export loudness target is set. */
  loudnessTargetOn: boolean;
}

/** Noise reduction strength that suits a recording `snrDb` over its background. */
export function suggestedDenoiseAmount(snrDb: number): number {
  const t = (CLEAN_SNR_DB - snrDb) / (CLEAN_SNR_DB - NOISY_SNR_DB);
  return Math.round(Math.min(1, Math.max(0.3, t)) * 20) / 20;
}

export function audioCheck(input: AudioCheckInput): AudioCheckItem[] {
  return [loudnessItem(input), noiseItem(input), channelsItem(input), clippingItem(input)];
}

function loudnessItem({ loudnessLufs, loudnessTargetOn }: AudioCheckInput): AudioCheckItem {
  if (loudnessLufs === null) return { id: "loudness", status: "unknown", lufs: null, fix: null };
  const off = loudnessLufs < QUIET_LUFS || loudnessLufs > LOUD_LUFS;
  return {
    id: "loudness",
    status: !off ? "good" : loudnessTargetOn ? "fixed" : "warn",
    lufs: Math.round(loudnessLufs * 10) / 10,
    fix: off && !loudnessTargetOn ? { tool: "loudnessTarget" } : null,
  };
}

function noiseItem({ pauseNoise, cleanup }: AudioCheckInput): AudioCheckItem {
  const base = { id: "noise" as const, noiseFloorDb: null, snrDb: null, digitalSilence: false, fix: null };
  if (!pauseNoise) return { ...base, status: "unknown" };
  if (pauseNoise.digitalSilence) return { ...base, status: "good", digitalSilence: true };
  const { noiseFloorDb, speechLevelDb } = pauseNoise;
  if (noiseFloorDb === null || speechLevelDb === null) return { ...base, status: "unknown" };
  const snrDb = Math.round(speechLevelDb - noiseFloorDb);
  const noisy = snrDb < CLEAN_SNR_DB;
  return {
    ...base,
    noiseFloorDb: Math.round(noiseFloorDb),
    snrDb,
    status: !noisy ? "good" : cleanup.denoise.enabled ? "fixed" : "warn",
    fix: noisy && !cleanup.denoise.enabled ? { tool: "denoise", amount: suggestedDenoiseAmount(snrDb) } : null,
  };
}

function channelsItem({ channels, cleanup }: AudioCheckInput): AudioCheckItem {
  if (!channels) return { id: "channels", status: "unknown", liveChannel: null, gapDb: null, fix: null };
  const one = detectOneSided(channels);
  if (!one) return { id: "channels", status: "good", liveChannel: null, gapDb: null, fix: null };
  return {
    id: "channels",
    status: cleanup.centre ? "fixed" : "warn",
    liveChannel: one.live,
    gapDb: one.gapDb,
    fix: cleanup.centre ? null : { tool: "centre" },
  };
}

function clippingItem({ channels }: AudioCheckInput): AudioCheckItem {
  if (!channels) return { id: "clipping", status: "unknown", clippedChannels: 0, fix: null };
  const clipped = channels.filter(isClipped).length;
  // Nothing here repairs clipping: the finding says to record lower next time.
  return { id: "clipping", status: clipped > 0 ? "warn" : "good", clippedChannels: clipped, fix: null };
}
