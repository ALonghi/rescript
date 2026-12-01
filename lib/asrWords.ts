/**
 * Mapping ASR word output (Whisper chunks, Parakeet words) from a speech
 * segment onto the original media timeline. Pure, so it is tested without a
 * model.
 */
import type { Word } from "./types";

export type AsrChunk = { text: string; timestamp: [number, number | null] };

/** Nominal length given to a word whose end timestamp is missing or unusable. */
const FALLBACK_WORD_S = 0.5;

/** Map Whisper word chunks from a segment onto the original media timeline. */
export function wordsFromChunks(
  chunks: AsrChunk[],
  offsetS: number,
  segmentDuration: number,
  mediaDuration: number
): Word[] {
  const clampLocal = (t: number) => Math.min(Math.max(t, 0), segmentDuration);
  const usable = chunks
    .map((c) => ({ text: c.text.trim(), timestamp: c.timestamp }))
    .filter((c) => c.text.length > 0);

  return usable.map((c, i) => {
    const localStart = clampLocal(c.timestamp[0] ?? 0);
    // Word timestamps come from DTW over the encoder's cross-attention, and
    // that window is always the full 30 s zero-padded input — so the last word
    // of a short slice regularly comes back ending at ~29.98 s no matter how
    // little audio there was. An end past the slice is not a long word, it is a
    // missing timestamp: fall back to a nominal length, bounded by the next
    // word. (Clamping to the media duration instead once produced a single
    // 13.7 s "word" covering the whole tail of the timeline.)
    const next = usable[i + 1];
    const nextStart = next
      ? clampLocal(next.timestamp[0] ?? segmentDuration)
      : segmentDuration;
    const rawEnd = c.timestamp[1];
    const localEnd =
      rawEnd != null && rawEnd <= segmentDuration
        ? clampLocal(rawEnd)
        : Math.min(localStart + FALLBACK_WORD_S, Math.max(localStart, nextStart));

    let start = offsetS + localStart;
    let end = offsetS + Math.max(localEnd, localStart);
    if (mediaDuration > 0) {
      start = Math.min(start, mediaDuration);
      end = Math.min(end, mediaDuration);
    }
    start = Math.max(0, start);
    return {
      id: i,
      text: c.text,
      start,
      end: Math.max(end, start + 0.02),
      speaker: 0,
      deleted: false,
    };
  });
}

/** Map Parakeet word timestamps onto the original media timeline. */
export function wordsFromParakeet(
  words: Array<{ text: string; start_time: number; end_time: number }>,
  offsetS: number,
  segmentDuration: number,
  mediaDuration: number
): Word[] {
  const clampLocal = (t: number) => Math.min(Math.max(t, 0), segmentDuration);
  const usable = words
    .map((w) => ({
      text: w.text.trim(),
      start: w.start_time,
      end: w.end_time,
    }))
    .filter((w) => w.text.length > 0);

  return usable.map((w, i) => {
    const localStart = clampLocal(w.start);
    const next = usable[i + 1];
    const nextStart = next ? clampLocal(next.start) : segmentDuration;
    const localEnd =
      Number.isFinite(w.end) && w.end <= segmentDuration + 0.05
        ? clampLocal(w.end)
        : Math.min(localStart + FALLBACK_WORD_S, Math.max(localStart, nextStart));

    let start = offsetS + localStart;
    let end = offsetS + Math.max(localEnd, localStart);
    if (mediaDuration > 0) {
      start = Math.min(start, mediaDuration);
      end = Math.min(end, mediaDuration);
    }
    start = Math.max(0, start);
    return {
      id: i,
      text: w.text,
      start,
      end: Math.max(end, start + 0.02),
      speaker: 0,
      deleted: false,
    };
  });
}
