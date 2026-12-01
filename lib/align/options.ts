/** Options shared by every stage of word-timestamp alignment (see ./index.ts). */

export interface AlignOptions {
  frameSize?: number;
  sampleRate?: number;
  /** Widest correction considered, searched in both directions. Default 0.6. */
  maxLagS?: number;
  /** Lag search granularity in seconds. Default 0.01. */
  lagStepS?: number;
  /** How far a word start may move to land on a VAD onset. Default 0.08. */
  maxSnapS?: number;
  /**
   * A word boundary counts as a pause landmark when the neighbouring word is at
   * least this far away. Default 0.06 — Whisper emits words back to back, so any
   * gap at all marks a real pause.
   */
  minGapS?: number;
  /** How far a landmark may sit from a VAD edge and still be considered a match. Default 0.3. */
  landmarkTolS?: number;
  /** Words are never shortened below this. Default 0.02. */
  minWordS?: number;
  /** Media duration; times are clamped to it when > 0. */
  duration?: number;
  /**
   * Mono PCM at `sampleRate`. When supplied, the global shift is estimated from
   * loudness rises rather than the VAD mask, which is the only thing that works on
   * speech with no pauses. Strongly recommended.
   */
  audio?: Float32Array;
  /**
   * Speech onsets to anchor and snap to, already refined against the audio. When
   * omitted they are derived from `speechFrames` unrefined. `alignWordsToSpeech`
   * sets this so the envelope is built once rather than per helper.
   */
  onsets?: number[];
}
