/**
 * A project's clean-up settings: the processing that changes the sound
 * rather than just its level (voice clarity, noise reduction, centring a
 * one-sided recording) and what fills a muted span. Saved with the project and
 * read back leniently, so older projects (which have none) still open.
 *
 * Dependency-free (compiled into the Electron main process).
 */

export interface AmountSetting {
  enabled: boolean;
  /** 0–1 strength. */
  amount: number;
}

/** What a muted span sounds like: digital silence, or the room's own background. */
export type MuteFill = "silence" | "roomTone";

export interface CleanupSettings {
  /** Rumble filter, low-mid cut, presence lift, de-essing and light compression. */
  clarity: AmountSetting;
  /** Spectral noise reduction, taught from a pause the transcript finds. */
  denoise: AmountSetting;
  /**
   * Copy a one-sided recording's live channel to both sides. Which side is
   * live is measured each time the media is opened, never stored.
   */
  centre: boolean;
  muteFill: MuteFill;
}

/** Where clarity starts: clearly audible on a laptop speaker, short of harsh. */
export const DEFAULT_CLARITY_AMOUNT = 0.6;
/** Where noise reduction starts: pauses about 20 dB quieter, speech left alone (measured). */
export const DEFAULT_DENOISE_AMOUNT = 0.5;

export const DEFAULT_CLEANUP_SETTINGS: CleanupSettings = {
  clarity: { enabled: false, amount: DEFAULT_CLARITY_AMOUNT },
  denoise: { enabled: false, amount: DEFAULT_DENOISE_AMOUNT },
  centre: false,
  muteFill: "roomTone",
};

export function clampAmount(amount: unknown, fallback: number): number {
  return typeof amount === "number" && Number.isFinite(amount)
    ? Math.min(1, Math.max(0, amount))
    : fallback;
}

function amountSetting(raw: unknown, fallback: number): AmountSetting {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return { enabled: r.enabled === true, amount: clampAmount(r.amount, fallback) };
}

/** Settings from a saved project or bundle: anything unknown falls back to the default. */
export function normalizeCleanupSettings(raw: unknown): CleanupSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_CLEANUP_SETTINGS;
  const r = raw as Record<string, unknown>;
  return {
    clarity: amountSetting(r.clarity, DEFAULT_CLARITY_AMOUNT),
    denoise: amountSetting(r.denoise, DEFAULT_DENOISE_AMOUNT),
    centre: r.centre === true,
    muteFill: r.muteFill === "silence" ? "silence" : "roomTone",
  };
}
