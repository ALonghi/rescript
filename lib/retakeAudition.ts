"use client";

/**
 * A retake audition (lib/store/retakesSlice.ts `previewRetake`): the
 * recording played as it is from the audition's start, over its own skips
 * (a stumble played as if cut), to its end, where it pauses and clears
 * itself; the edit's cuts are skipped as the preview always did. While one
 * runs, the preview's player (lib/previewPlayer.ts) leaves the element to it.
 */
import { cutRangeAt, PLAYHEAD_EPSILON_S } from "./edits";
import { selectCuts } from "./editPlan";
import { useEditorStore, type RetakePreview } from "./store";
import type { TimeRange } from "./types";

/**
 * Where an audition playing at media time `t` goes (`preview`: the one
 * running, null once it's over): past the skip it's in; over, where that's
 * its end (`stop`); else past the edit's cut it's in (`cuts`). `to`: the
 * media time to seek to, null for none.
 */
export function auditionStep(t: number, preview: RetakePreview | null, cuts: TimeRange[]): { to: number | null; stop: boolean } {
  let at = t;
  let to: number | null = null;
  if (preview) {
    const skip = preview.skip.find((r) => at >= r.start && at < r.end);
    if (skip) at = to = skip.end + PLAYHEAD_EPSILON_S;
    if (at >= preview.end) return { to, stop: true };
  }
  const cut = cutRangeAt(at, cuts);
  return cut ? { to: cut.end + PLAYHEAD_EPSILON_S, stop: false } : { to, stop: false };
}

/**
 * Seconds of play, at speed `rate`, from media time `t` until an audition
 * (`preview`; null once it's over) has something to do: now, inside a skip
 * or a cut or at its end; else where the next skip or cut starts, or it
 * ends. When a hidden tab, which has no animation frames, steps next: a
 * readout tick's wait would play a stumble meant to be skipped, or run on
 * past the audition's end, for up to that long.
 */
export function auditionDue(t: number, preview: RetakePreview | null, cuts: TimeRange[], rate: number): number {
  const step = auditionStep(t, preview, cuts);
  if (step.to !== null || step.stop) return 0;
  let next = preview ? preview.end : Infinity;
  for (const r of preview?.skip ?? []) if (r.start > t) next = Math.min(next, r.start);
  for (const c of cuts) if (c.start > t) next = Math.min(next, c.start);
  return (next - t) / Math.max(0.0625, rate);
}

/**
 * One step of the audition `preview` (the store's; null once it's over)
 * playing on `el` ({@link auditionStep}), over once paused from elsewhere
 * after it was `seen` playing. Returns the audition seen playing now (vs.
 * still starting: its play() not in yet), and the media time `el` is at.
 */
export function auditionTick(
  el: HTMLMediaElement,
  preview: RetakePreview | null,
  seen: RetakePreview | null
): { seen: RetakePreview | null; t: number } {
  const s = useEditorStore.getState();
  let t = el.currentTime;
  let playing = seen;
  if (!el.paused) {
    if (preview) playing = preview;
    const step = auditionStep(t, preview, selectCuts(s));
    if (step.to !== null) {
      el.currentTime = step.to;
      t = el.currentTime;
    }
    if (step.stop) {
      el.pause();
      s.stopRetakePreview();
    }
  } else if (preview && seen === preview) {
    // Paused from elsewhere (or the media ended): the audition is over.
    s.stopRetakePreview();
  }
  if (!useEditorStore.getState().retakePreview) playing = null;
  return { seen: playing, t };
}
