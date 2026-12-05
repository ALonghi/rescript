import type { SpeedRegion } from "./speed";

/** A single transcribed word, timed against the original media. */
export interface Word {
  id: number;
  /** The word text (no surrounding whitespace). */
  text: string;
  /** Start time in seconds, in original media time. */
  start: number;
  /** End time in seconds, in original media time. */
  end: number;
  /** Sequential speaker index (0-based). -1 when unknown. */
  speaker: number;
  /** Deleted words are cut out of the video. */
  deleted: boolean;
}

/** A half-open time range [start, end) in original media seconds. */
export interface TimeRange {
  start: number;
  end: number;
}

/**
 * A user-placed cut that is not owned by a deleted word.
 * Used for blade/trim edits after splitting clips.
 */
export interface ManualCut {
  id: number;
  start: number;
  end: number;
}

/**
 * A structural split point in original media time.
 * Subdivides keep ranges into independently selectable clips (Descript-style scenes).
 */
export interface SceneBoundary {
  id: number;
  time: number;
}

/** Named speaker in the project (id matches Word.speaker). */
export interface SpeakerInfo {
  id: number;
  name: string;
}

/**
 * What fills inserted time:
 * - a pause holds the frame before it over the recording's own room tone;
 * - a range plays a copy of the original media's [start, end) at `rate`
 *   (a duplicated section, or one moved here: its original place is cut).
 */
export type InsertionFill =
  | { kind: "pause" }
  | {
      kind: "range";
      /** Original-media seconds the copy plays from and to. */
      start: number;
      end: number;
      /** Its speed (1 = as recorded). */
      rate: number;
    };

/**
 * Time added to the edit at a point of the original media — the one thing an
 * edit can add rather than take away. Anchored in original time like a split,
 * so it never moves or renames a word (lib/insertions.ts places it). Several
 * at one point play in the order they're listed.
 */
export interface Insertion {
  id: number;
  /** Original-media seconds it's inserted at. */
  at: number;
  /** Seconds it adds to the edit (a range's: its length over its rate). */
  duration: number;
  fill: InsertionFill;
}

/**
 * A named point on the edit (lib/markers.ts), written as a chapter start by
 * exports. Anchored at a time of the recording, or — when `insertion` is set
 * and still there — `offset` seconds into that pause or copy.
 */
export interface Marker {
  id: number;
  name: string;
  /** Original-media seconds. */
  at: number;
  insertion?: number;
  offset?: number;
}

/** A stretch of the original media that plays faster or slower (lib/speed.ts). */
export type { SpeedRegion };

/** Snapshot of all edit state for undo/redo. */
export interface EditSnapshot {
  words: Word[];
  manualCuts: ManualCut[];
  sceneBoundaries: SceneBoundary[];
  speakers: SpeakerInfo[];
  /** Volume set on selections, mutes included (lib/audio/regions.ts). */
  volumeRegions: import("./audio/regions").VolumeRegion[];
  /** Pauses and copies added to the edit (lib/insertions.ts). */
  insertions: Insertion[];
  /** Speed set on stretches of the recording (lib/speed.ts). */
  speedRegions: SpeedRegion[];
  /** Markers, the export's chapters (lib/markers.ts). */
  markers: Marker[];
}

/** A contiguous kept segment of media, optionally subdivided by scene boundaries. */
export interface ClipSegment {
  /** Stable key for React / selection (`start` fixed at creation is not stable after trim). */
  id: string;
  start: number;
  end: number;
  index: number;
}

/** Consecutive words spoken by the same speaker (derived for rendering). */
export interface SpeakerTurn {
  speaker: number;
  words: Word[];
}

export type EditorStatus =
  | "idle" // no video loaded
  | "preparing" // loading ffmpeg / extracting audio
  | "transcribing" // whisper + diarization running
  | "ready" // editable
  | "exporting"
  | "error";

export interface ProgressInfo {
  /** Short human-readable description of the current step. */
  message: string;
  /** 0..1, or null for indeterminate. */
  value: number | null;
}

/** Messages posted from the transcription worker to the main thread. */
export type WorkerResponse =
  | { type: "progress"; message: string; value: number | null }
  | { type: "partial"; text: string }
  | { type: "complete"; words: Word[] }
  /**
   * `cause` marks failures whose origin is the user's environment rather than
   * the app, so the main thread can skip crash reporting for them.
   */
  | { type: "error"; message: string; cause?: "network" };

export interface WorkerRequest {
  audio: Float32Array;
  /** Total media duration in seconds (used for progress estimation). */
  duration: number;
  /** Which local speech model to use (see lib/models.ts). */
  model: import("./models").ModelId;
  /**
   * Transcript language: conditions Whisper decoding, selects the CTC aligner,
   * and is passed through for Parakeet alignment (Parakeet ASR still auto-detects).
   */
  language: import("./languages").TranscriptLanguage;
}
