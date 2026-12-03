/**
 * "Shorten pauses" in the Tools menu, its decisions as plain functions:
 * whether it's offered, what each of its two values can be set to (the
 * length a pause is shortened to always stays under the length that counts
 * as long), and how the values and the time saved read. The pauses
 * themselves, and the settings suggested for a speaker, come from
 * lib/silences.ts.
 */
import { findLongPauses, MIN_PAUSE_TARGET, suggestPauseSettings } from "@/lib/silences";
import type { ManualCut, Word } from "@/lib/types";
import { clockTime } from "../audio/audioModel";

/** Shorten pauses longer than `longerThan` seconds down to `target`. */
export interface PauseSettings {
  longerThan: number;
  target: number;
}

export interface StepLimits {
  min: number;
  max: number;
  step: number;
}

export const LONGER_THAN_STEP = 0.1;
export const TARGET_STEP = 0.05;
/** Shorter pauses are ordinary spacing between phrases ("Remove silences" is for those). */
export const MIN_LONGER_THAN = 0.5;
export const MAX_LONGER_THAN = 5;
export const MAX_TARGET = 2;

const round = (s: number) => Number(s.toFixed(6));

/** How many pauses the tool would shorten as it opens (at the settings suggested for this speaker): zero hides it. */
export function suggestedPauseCount(words: Word[], duration: number, manualCuts: ManualCut[]): number {
  const { longerThan, target } = suggestPauseSettings(words, duration, manualCuts);
  return findLongPauses(words, duration, manualCuts, longerThan, target).length;
}

/** The range each value can take, given the other: the target stays a step under the threshold. */
export function pauseLimits(s: PauseSettings): { longerThan: StepLimits; target: StepLimits } {
  return {
    longerThan: {
      min: Math.max(MIN_LONGER_THAN, round(s.target + LONGER_THAN_STEP)),
      max: MAX_LONGER_THAN,
      step: LONGER_THAN_STEP,
    },
    target: {
      min: MIN_PAUSE_TARGET,
      max: Math.max(MIN_PAUSE_TARGET, Math.min(MAX_TARGET, round(s.longerThan - LONGER_THAN_STEP))),
      step: TARGET_STEP,
    },
  };
}

/** A setting as the steppers show it: "1.0s", "0.45s" (localised; `locale` a BCP 47 tag). */
export function formatPauseSeconds(seconds: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "narrow",
    minimumFractionDigits: 1,
    maximumFractionDigits: 2,
  }).format(seconds);
}

/** Time saved: "2.5s" under ten seconds, "12s" under a minute, then "1:05". */
export function formatTimeSaved(seconds: number, locale: string): string {
  const tenths = seconds < 9.95;
  const shown = tenths ? Math.round(seconds * 10) / 10 : Math.round(seconds);
  if (shown >= 60) return clockTime(shown);
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "narrow",
    maximumFractionDigits: tenths ? 1 : 0,
  }).format(shown);
}
