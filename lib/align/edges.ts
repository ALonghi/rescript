/** Speech edges from the VAD flags, and nearest-value lookups over them. */
import { VAD_FRAME_SIZE, VAD_SAMPLE_RATE } from "../vad";
import type { AlignOptions } from "./options";

/** Times (seconds) where speech runs begin and end in the VAD flags. */
export interface SpeechEdges {
  onsets: number[];
  offsets: number[];
}

/**
 * Rising / falling edges of the VAD flags, in seconds.
 *
 * A frame flag covers `[i * frameS, (i + 1) * frameS)`, so an onset is reported
 * at the leading edge of the first speech frame and an offset at the leading
 * edge of the first silent frame after it.
 */
export function speechEdgesFromFrames(
  speechFrames: boolean[],
  { frameSize = VAD_FRAME_SIZE, sampleRate = VAD_SAMPLE_RATE }: AlignOptions = {}
): SpeechEdges {
  const frameS = frameSize / sampleRate;
  const onsets: number[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < speechFrames.length; i++) {
    const on = speechFrames[i];
    const wasOn = i > 0 && speechFrames[i - 1];
    if (on && !wasOn) onsets.push(i * frameS);
    else if (!on && wasOn) offsets.push(i * frameS);
  }
  // Speech running to the very last frame ends with the audio.
  if (speechFrames.length > 0 && speechFrames[speechFrames.length - 1]) {
    offsets.push(speechFrames.length * frameS);
  }
  return { onsets, offsets };
}

/**
 * Index of the first element of `sorted` that is >= `target`, or `length`.
 *
 * The arrays this file searches — VAD edges, anchors — are all ascending and
 * all get probed once per word, per lag candidate, or both. Scanning them
 * linearly makes those passes quadratic in the length of the recording, which
 * is unnoticeable on a clip and hundreds of milliseconds on an hour.
 */
export function lowerBound(sorted: number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Distance from `target` to the closest value in ascending `sorted`. */
export function nearestDistance(sorted: number[], target: number): number {
  if (sorted.length === 0) return Infinity;
  const i = lowerBound(sorted, target);
  const after = i < sorted.length ? sorted[i] - target : Infinity;
  const before = i > 0 ? target - sorted[i - 1] : Infinity;
  return Math.min(after, before);
}
