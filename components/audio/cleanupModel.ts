/**
 * The clean-up tools' UI decisions, as plain functions: which audio-check
 * findings the panel leads with and what they say, what the noise section can
 * offer, whether the pause it learned from can still be heard, what the tools
 * that are on do (one line each), when mutes can be filled with room tone,
 * and how the preview's render reads. No React, so tests import it directly.
 */
import type { AudioCheckItem, AudioFix } from "@/lib/audio/audioCheck";
import { selectAudioCheck, selectPauseNoise, type CleanupStateView } from "@/lib/audio/cleanupDerived";
import type { CleanupSettings } from "@/lib/audio/cleanupSettings";
import { memoLast, selectAudioSuggestions, selectKeepRanges } from "@/lib/audio/derived";
import type { PauseNoise } from "@/lib/audio/pauseNoise";
import type { AudioSuggestion } from "@/lib/audio/suggestions";
import type { CleanupPreviewState } from "@/lib/store/cleanupSlice";
import type { TimeRange } from "@/lib/types";
import { clockTime, suggestionCopy, type CopyLine, type SuggestionCopy } from "./audioModel";

// ---------------------------------------------------------------------------
// What the panel leads with
// ---------------------------------------------------------------------------

/** An audio-check finding the lead card offers to fix. */
export type CleanupFinding =
  | { kind: "centre"; live: 0 | 1; fix: AudioFix }
  | {
      kind: "denoise";
      fix: AudioFix;
      /** Where the pause noise reduction learns from starts, media seconds. */
      at: number;
      /** That pause, when the edit still plays enough of it to hear. */
      listen: TimeRange | null;
    };

/** One thing the audio panel leads with: a clean-up finding or a leveling / loudness suggestion. */
export type LeadItem = CleanupFinding | AudioSuggestion;

/** Shortest stretch of a pause worth a Listen. */
export const MIN_AUDIBLE_S = 0.3;

/** `range`, if the edit still plays at least {@link MIN_AUDIBLE_S} of it; null when it's (nearly) all cut. */
export function audibleRange(range: TimeRange, keep: readonly TimeRange[]): TimeRange | null {
  let kept = 0;
  for (const k of keep) kept += Math.max(0, Math.min(k.end, range.end) - Math.max(k.start, range.start));
  return kept >= MIN_AUDIBLE_S - 1e-9 ? { start: range.start, end: range.end } : null;
}

/**
 * What needs fixing, most noticeable first: a voice on one side (heard in one
 * ear), background noise, then leveling and loudness. Healthy findings, and
 * ones whose tool is already on, aren't listed. Loudness comes from the
 * suggestions, which quote the meter; the check's own loudness finding would
 * repeat it. Clipping has no fix (see {@link clippingAdvice}).
 */
export function leadItems(
  check: readonly AudioCheckItem[],
  suggestions: readonly AudioSuggestion[],
  noise: PauseNoise | null,
  keep: readonly TimeRange[]
): LeadItem[] {
  const out: LeadItem[] = [];
  for (const item of check) {
    if (item.id === "channels" && item.fix && item.liveChannel !== null) {
      out.push({ kind: "centre", live: item.liveChannel, fix: item.fix });
    }
  }
  for (const item of check) {
    // A noisy finding always comes with the pause it was measured in.
    if (item.id === "noise" && item.fix && noise?.sample) {
      out.push({ kind: "denoise", fix: item.fix, at: noise.sample.start, listen: audibleRange(noise.sample, keep) });
    }
  }
  return [...out, ...suggestions];
}

const leadItemsOf = memoLast(leadItems);

/** {@link leadItems} from the editor's state: the same array until an input changes. */
export function selectLeadItems(s: CleanupStateView): LeadItem[] {
  return leadItemsOf(selectAudioCheck(s), selectAudioSuggestions(s), selectPauseNoise(s), selectKeepRanges(s));
}

/** What a lead item's card says and offers. `liveLufs` as for {@link suggestionCopy}. */
export function leadItemCopy(item: LeadItem, liveLufs: number | null = null): SuggestionCopy {
  if (item.kind === "centre") {
    return {
      id: "centre",
      icon: "centre",
      title: item.live === 0 ? "audio.check.leftTitle" : "audio.check.rightTitle",
      body: "audio.check.oneSidedBody",
      bodyParams: {},
      action: "audio.check.centreAction",
      actionParams: {},
      listen: null,
    };
  }
  if (item.kind === "denoise") {
    return {
      id: "noise",
      icon: "noise",
      title: "audio.check.noiseTitle",
      body: "audio.noise.learned",
      bodyParams: { time: clockTime(item.at) },
      action: "audio.check.noiseAction",
      actionParams: {},
      listen: item.listen,
    };
  }
  return suggestionCopy(item, liveLufs);
}

/** Whether the recording clipped: worth one line of advice, as nothing here can repair it. */
export function clippingAdvice(check: readonly AudioCheckItem[]): boolean {
  return check.some((item) => item.id === "clipping" && item.status === "warn");
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/**
 * What the clean-up tools that are on do to this recording, one line each,
 * in the order they process it. Centring a recording that isn't one-sided,
 * and reducing noise where the pauses are digital silence, do nothing, so
 * they aren't claimed.
 */
export function cleanupLines(cleanup: CleanupSettings, oneSided: boolean, noise: PauseNoise | null): CopyLine[] {
  const lines: CopyLine[] = [];
  if (cleanup.centre && oneSided) lines.push({ key: "audio.enhanced.centered" });
  if (cleanup.denoise.enabled && !noise?.digitalSilence) lines.push({ key: "audio.enhanced.denoised" });
  if (cleanup.clarity.enabled) lines.push({ key: "audio.enhanced.clarity" });
  return lines;
}

/** What the noise reduction section says under its title. */
export type NoiseView =
  /** The pauses are digital silence: nothing to remove, so nothing is offered. */
  | { kind: "silent" }
  /** It learns from the pause at `at` (`listen`: that pause, when it can still be heard). */
  | { kind: "learned"; at: number; listen: TimeRange | null }
  /** No pause measured yet (no transcript) or none steady enough: what it does. */
  | { kind: "help" };

export function noiseView(noise: PauseNoise | null, keep: readonly TimeRange[]): NoiseView {
  if (noise?.digitalSilence) return { kind: "silent" };
  if (noise?.sample) return { kind: "learned", at: noise.sample.start, listen: audibleRange(noise.sample, keep) };
  return { kind: "help" };
}

/**
 * Whether a mute can be filled with room tone, so the choice is worth
 * offering: there's a pause to loop, and the pauses aren't digital silence
 * (a mute there already sounds like the rest).
 */
export function roomToneAvailable(noise: PauseNoise | null): boolean {
  return !!noise?.sample && !noise.digitalSilence;
}

// ---------------------------------------------------------------------------
// The preview render
// ---------------------------------------------------------------------------

/** Below this the render has only just started: a spinning arc reads better than an empty ring. */
const FIRST_PROGRESS = 0.02;

/** What the preview indicator shows: nothing, a render under way (`progress` 0–1, null while unknown), or a failure. */
export type PreviewIndicator = { kind: "rendering"; progress: number | null } | { kind: "error" } | null;

export function previewIndicator(state: CleanupPreviewState): PreviewIndicator {
  if (state.status === "error") return { kind: "error" };
  if (state.status !== "rendering") return null;
  const p = state.progress;
  return { kind: "rendering", progress: p === null || !(p >= FIRST_PROGRESS) ? null : Math.min(1, p) };
}
