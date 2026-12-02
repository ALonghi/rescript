/** Settings and result types shared by the retake detectors (see ./index.ts). */

/** Tuning knobs. Every threshold the detectors use lives here. */
export interface RetakeSettings {
  /** Longest phrase (in words) the repeat detector looks for. */
  maxRepeatPhraseWords: number;
  /** Longest silence (s) between two copies of a repeat. */
  maxRepeatGapS: number;
  /** A pause at least this long (s) ends a segment. */
  segmentPauseS: number;
  /** A pause at least this long (s) counts as a break inside a segment. */
  breakPauseS: number;
  /** Longest abandoned attempt (in words) a restart may cut. */
  maxRestartWords: number;
  /**
   * Words a restart must repeat when no pause, filler or punctuation marks it.
   * Kept high: "the more you practice the more you learn" has the same shape.
   */
  minRestartMatchWords: number;
  /** Share of the earlier take's words found, in order, in the later one. */
  retakeMinSimilarity: number;
  /** Longest silence (s) between an earlier take and the next one. */
  retakeMaxGapS: number;
  /** Earlier takes longer than this (words) are never cut as a whole. */
  maxRetakeWords: number;
  /** Short segments (words) allowed between two takes ("Wait.", "Sorry."). */
  maxInterjectionWords: number;
  /** How many segments back a retake may reach. */
  retakeLookbackSegments: number;
  /** Suggestions below this confidence are dropped. */
  minConfidence: number;
}

export const DEFAULT_RETAKE_SETTINGS: Readonly<RetakeSettings> = Object.freeze({
  maxRepeatPhraseWords: 8,
  maxRepeatGapS: 1.5,
  segmentPauseS: 1.0,
  breakPauseS: 0.35,
  maxRestartWords: 8,
  minRestartMatchWords: 4,
  retakeMinSimilarity: 0.6,
  retakeMaxGapS: 10,
  maxRetakeWords: 40,
  maxInterjectionWords: 2,
  retakeLookbackSegments: 3,
  minConfidence: 0.35,
});

/**
 * - `stutter`: one word (or a cut-off fragment of it) said again.
 * - `repeat`: a short phrase said again.
 * - `restart`: a clause abandoned and started over within a sentence.
 * - `retake`: a whole sentence (or false start) redone.
 */
export type RetakeKind = "stutter" | "repeat" | "restart" | "retake";

/** Why a suggestion was made, as data so the UI can phrase it in any locale. */
export type RetakeReason =
  /** "th- the": `text` is the fragment, `phrase` the full word. */
  | { code: "partial-word"; text: string; phrase: string }
  /** `phrase` said `count` times in a row. */
  | { code: "repeated-word"; phrase: string; count: number }
  | { code: "repeated-phrase"; phrase: string; count: number }
  /** Restarted at `phrase` after abandoning `text`. */
  | { code: "restart"; phrase: string; text: string }
  /** `count` takes of one sentence; `similarity` is 0..1 for the closest pair. */
  | { code: "retake"; phrase: string; count: number; similarity: number };

export interface RetakeSuggestion {
  /**
   * Stable across recomputes while the words it covers stay the same, so a
   * dismissal survives unrelated edits elsewhere in the transcript.
   */
  id: string;
  kind: RetakeKind;
  /** 0..1 — how sure the heuristics are that cutting is right. */
  confidence: number;
  /** Words to delete, in transcript order (all currently not deleted). */
  cutWordIds: number[];
  /** The take that stays — the last repetition. */
  keepWordIds: number[];
  /** Time span of the cut, in original media seconds. */
  cutStart: number;
  cutEnd: number;
  /** Time span of the kept take, in original media seconds. */
  keepStart: number;
  keepEnd: number;
  reason: RetakeReason;
}
