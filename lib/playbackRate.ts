/**
 * Preview playback speed: the offered speeds, stepping between them, applying
 * a speed to a media element, and remembering the choice between visits.
 * Only the in-app preview is affected; exports always render at 1×.
 */

/**
 * Speeds offered by the speed control and the `<` / `>` shortcuts, slowest
 * first. Three either side of normal so 1× sits mid-track: the slow side is
 * what placing a cut precisely leans on, the fast side is for skimming.
 */
export const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export const DEFAULT_PLAYBACK_RATE = 1;

export const SLOWEST_PLAYBACK_RATE = PLAYBACK_RATES[0];
export const FASTEST_PLAYBACK_RATE = PLAYBACK_RATES[PLAYBACK_RATES.length - 1];

/** Tolerance for comparing rates that went through arithmetic or storage. */
const EPS = 1e-6;

const STORAGE_KEY = "rescript.playbackRate";

export function sameRate(a: number, b: number): boolean {
  return Math.abs(a - b) < EPS;
}

/**
 * Position of `rate` among {@link PLAYBACK_RATES}: the nearest offered speed,
 * a tie going to the one closer to normal. Non-finite input → normal speed.
 */
export function playbackRateIndex(rate: number): number {
  const target = Number.isFinite(rate) ? rate : DEFAULT_PLAYBACK_RATE;
  let best = 0;
  for (let i = 1; i < PLAYBACK_RATES.length; i++) {
    const d = Math.abs(PLAYBACK_RATES[i] - target);
    const bestD = Math.abs(PLAYBACK_RATES[best] - target);
    if (
      d < bestD - EPS ||
      (Math.abs(d - bestD) <= EPS &&
        Math.abs(PLAYBACK_RATES[i] - DEFAULT_PLAYBACK_RATE) <
          Math.abs(PLAYBACK_RATES[best] - DEFAULT_PLAYBACK_RATE))
    ) {
      best = i;
    }
  }
  return best;
}

/**
 * The offered speed nearest to `rate`, so the speed in use always has a stop
 * on the control (a value saved by an older build, a typo in storage, …).
 */
export function snapPlaybackRate(rate: number): number {
  return PLAYBACK_RATES[playbackRateIndex(rate)];
}

/**
 * The next offered speed slower (-1) or faster (1) than `rate`, or `rate`
 * itself at either end. Works from an off-grid rate too (e.g. 0.6 → 0.75).
 */
export function stepPlaybackRate(rate: number, direction: -1 | 1): number {
  const next =
    direction > 0
      ? PLAYBACK_RATES.find((r) => r > rate + EPS)
      : PLAYBACK_RATES.findLast((r) => r < rate - EPS);
  return next ?? rate;
}

export type PlaybackTempo = "slow" | "normal" | "fast";

/** Which side of normal speed `rate` is on. */
export function playbackTempo(rate: number): PlaybackTempo {
  if (sameRate(rate, DEFAULT_PLAYBACK_RATE)) return "normal";
  return rate < DEFAULT_PLAYBACK_RATE ? "slow" : "fast";
}

/** The landmark a speed sits on, if any: either end of the range, or normal. */
export function playbackRateLandmark(
  rate: number
): "slowest" | "normal" | "fastest" | null {
  if (sameRate(rate, SLOWEST_PLAYBACK_RATE)) return "slowest";
  if (sameRate(rate, FASTEST_PLAYBACK_RATE)) return "fastest";
  if (sameRate(rate, DEFAULT_PLAYBACK_RATE)) return "normal";
  return null;
}

const numberFormats = new Map<string, Intl.NumberFormat>();

/**
 * The bare number, in the locale's own decimal style ("0.75", "0,75") with
 * no trailing zeros. `locale` is a BCP-47 tag.
 */
export function formatPlaybackRateNumber(rate: number, locale = "en"): string {
  let format = numberFormats.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    numberFormats.set(locale, format);
  }
  return format.format(rate);
}

/** "0.25×", "1×", "1.5×" ("0,25×" where the locale writes a decimal comma). */
export function formatPlaybackRate(rate: number, locale = "en"): string {
  return `${formatPlaybackRateNumber(rate, locale)}×`;
}

/**
 * Set both rates on the element: `defaultPlaybackRate`, which survives a
 * source reload (which resets `playbackRate`), and `playbackRate` while it's
 * paused. Not on one playing: its speed changed under it froze its picture
 * (42–62 ms going from 1× to 2×, measured on a Mac) while its sound went on,
 * so the preview's player hands playback over to its other element at the
 * new speed instead (lib/respeed.ts). Pitch is preserved so slowed speech
 * stays natural.
 */
export function applyPlaybackRate(media: HTMLMediaElement, rate: number): void {
  media.defaultPlaybackRate = rate;
  if (media.paused) media.playbackRate = rate;
  media.preservesPitch = true;
}

/** Read the last-used speed from localStorage (normal speed if unset/invalid). */
export function loadPlaybackRatePreference(): number {
  if (typeof window === "undefined") return DEFAULT_PLAYBACK_RATE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const value = raw == null ? NaN : Number(raw);
    if (Number.isFinite(value) && value > 0) return snapPlaybackRate(value);
  } catch {
    // private mode / disabled storage
  }
  return DEFAULT_PLAYBACK_RATE;
}

/** Persist the speed for the next visit. */
export function savePlaybackRatePreference(rate: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, String(rate));
  } catch {
    // private mode / disabled storage
  }
}
