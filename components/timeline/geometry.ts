/**
 * Timeline layout shared by the canvas painter and the DOM layers drawn over
 * it, so the two can't disagree about where the lanes are.
 */

/** Height of the time ruler at the top. */
export const RULER_H = 18;
/** Height of the word-chip lane under the ruler; the waveform track fills the rest. */
export const WORDBAR_H = 28;
/** Inset + radius for selected clip/cut outlines (`rounded-sm` ≈ 2px). */
export const SELECTION_INSET = 2;
export const SELECTION_RADIUS = 2;
