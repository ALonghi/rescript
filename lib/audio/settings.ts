/**
 * A project's audio settings: voice leveling and the export loudness target.
 * Saved with the project and read back leniently, so older projects (which
 * have none) and newer ones (with options this build doesn't know) still open.
 *
 * Dependency-free: the Electron main process compiles lib/audio through
 * lib/exportArgs.ts.
 */

import {
  DEFAULT_CLEANUP_SETTINGS,
  normalizeCleanupSettings,
  type CleanupSettings,
} from "./cleanupSettings";

/** Integrated-loudness targets offered on export, in LUFS. */
export const LOUDNESS_TARGETS = {
  /** Apple Podcasts' published spec. */
  podcast: -16,
  /** YouTube and Spotify normalise playback to about -14. */
  streaming: -14,
  /** EBU R128 broadcast. */
  broadcast: -23,
} as const;

export type LoudnessTargetId = "off" | keyof typeof LOUDNESS_TARGETS;

export const LOUDNESS_TARGET_IDS: readonly LoudnessTargetId[] = [
  "off",
  "podcast",
  "streaming",
  "broadcast",
];

export interface LevelingSettings {
  enabled: boolean;
  /** 0–1: how far quiet and loud phrases are pulled toward the typical level. */
  amount: number;
}

export interface AudioSettings {
  leveling: LevelingSettings;
  loudnessTarget: LoudnessTargetId;
  /** Clarity, noise reduction, centring and mute fill (lib/audio/cleanupSettings.ts). */
  cleanup: CleanupSettings;
}

/** Where the amount slider starts. Strong enough to hear, short of flattening. */
export const DEFAULT_LEVELING_AMOUNT = 0.8;

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  leveling: { enabled: false, amount: DEFAULT_LEVELING_AMOUNT },
  loudnessTarget: "off",
  cleanup: DEFAULT_CLEANUP_SETTINGS,
};

/** The target in LUFS, or null when the export keeps the edit's own loudness. */
export function loudnessTargetLufs(id: LoudnessTargetId): number | null {
  return id === "off" ? null : LOUDNESS_TARGETS[id];
}

export function isLoudnessTargetId(value: unknown): value is LoudnessTargetId {
  return LOUDNESS_TARGET_IDS.includes(value as LoudnessTargetId);
}

export function clampLevelingAmount(amount: number): number {
  return Number.isFinite(amount) ? Math.min(1, Math.max(0, amount)) : DEFAULT_LEVELING_AMOUNT;
}

/** Settings from a saved project or bundle: anything unknown falls back to the default. */
export function normalizeAudioSettings(raw: unknown): AudioSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_AUDIO_SETTINGS;
  const { leveling, loudnessTarget, cleanup } = raw as Record<string, unknown>;
  const lev = leveling && typeof leveling === "object" ? (leveling as Record<string, unknown>) : {};
  return {
    leveling: {
      enabled: lev.enabled === true,
      amount:
        typeof lev.amount === "number" ? clampLevelingAmount(lev.amount) : DEFAULT_LEVELING_AMOUNT,
    },
    loudnessTarget: isLoudnessTargetId(loudnessTarget) ? loudnessTarget : "off",
    cleanup: normalizeCleanupSettings(cleanup),
  };
}
