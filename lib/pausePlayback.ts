/**
 * Playing the pauses an edit adds, as decisions the preview's playback loop
 * (hooks/usePausePlayback.ts) acts on. A pause has no media: the element is
 * held on the pause's point (the frame before it on screen) while its time
 * runs on the clock, then playback carries on from the point. Several pauses
 * at one point play as one queue, back to back.
 */
import type { PlacedInsertion } from "./insertions";

const EPS = 1e-6;

/**
 * The pauses playback reaches moving from media time `from` to `to`: those at
 * the first point `p` with from < p ≤ to, in the order they play; empty when
 * there's none.
 */
export function pausesCrossed(placed: readonly PlacedInsertion[], from: number, to: number): PlacedInsertion[] {
  if (!(to > from)) return [];
  const first = placed.find((p) => p.point > from + EPS && p.point <= to + EPS);
  return first ? pausesAt(placed, first.point) : [];
}

/** Every pause playing at `point`, in order. */
export function pausesAt(placed: readonly PlacedInsertion[], point: number): PlacedInsertion[] {
  return placed.filter((p) => Math.abs(p.point - point) <= EPS);
}

/** How far into a queue (seconds) `offset` into its pause `id` is; 0 when it isn't in it. */
export function queuePosition(queue: readonly PlacedInsertion[], id: number, offset: number): number {
  let before = 0;
  for (const p of queue) {
    if (p.id === id) return before + Math.min(Math.max(0, offset), p.duration);
    before += p.duration;
  }
  return 0;
}

/** Which pause, and how far into it, `position` seconds into a queue is; null once it's over. */
export function queueAt(
  queue: readonly PlacedInsertion[],
  position: number
): { id: number; offset: number } | null {
  let before = 0;
  for (const p of queue) {
    if (position < before + p.duration - EPS) return { id: p.id, offset: Math.max(0, position - before) };
    before += p.duration;
  }
  return null;
}

/**
 * Whether the media time moved further (or backwards) between two frames
 * than playing explains: a seek, or a cut skip. Nothing is crossed then. Nor
 * after a long gap between frames (a hidden tab gets none): a pause played
 * past unseen isn't stepped back into.
 */
export function playbackJumped(lastT: number, t: number, elapsedS: number, rate: number): boolean {
  if (elapsedS > 0.5) return true;
  const expected = lastT + Math.max(0, elapsedS) * rate;
  return Math.abs(t - expected) > 0.25 * Math.max(1, rate);
}
