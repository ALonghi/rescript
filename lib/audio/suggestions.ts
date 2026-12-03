/**
 * What the editor should offer to fix, decided from the recording rather
 * than left to the user: whether phrases drop quiet enough to be worth
 * leveling, and which loudness target suits the project. Each suggestion
 * carries the numbers that justify it, for the UI to say why in one line.
 */
import type { LevelingPassage } from "./leveler";
import { LOUDNESS_TARGETS, type AudioSettings, type LoudnessTargetId } from "./settings";

/** A passage this far under the speaker's typical level is worth lifting. */
export const QUIET_PASSAGE_DB = 4;

/** Off-target by less than this, a loudness target is a nicety, not a fix. */
const LOUDNESS_SLACK_DB = 3;

export type AudioSuggestion =
  | {
      kind: "level-voice";
      /** Passages at least {@link QUIET_PASSAGE_DB} under the typical level. */
      quietPassages: number;
      /** How far under the typical level the quietest one is, in dB (positive). */
      quietestDb: number;
      /** Where the quietest passage starts and ends, in media seconds (for "listen"). */
      quietestAt: number;
      quietestEnd: number;
    }
  | {
      kind: "loudness-target";
      target: Exclude<LoudnessTargetId, "off">;
      /** The edit's estimated loudness now, in LUFS. */
      currentLufs: number;
      /** What the target changes it by, in dB. */
      changeDb: number;
    };

/** The target that fits the project: podcast for audio, streaming for video. */
export function recommendedLoudnessTarget(
  mediaKind: "audio" | "video" | null
): Exclude<LoudnessTargetId, "off"> {
  return mediaKind === "video" ? "streaming" : "podcast";
}

export interface SuggestionInput {
  settings: AudioSettings;
  mediaKind: "audio" | "video" | null;
  /** What full-strength leveling would do (amount 1), so suggestions don't depend on the slider. */
  fullLevelingPassages: readonly LevelingPassage[];
  /** The edit's estimated loudness with the current gain curve, or null. */
  estimateLufs: number | null;
}

/** Suggestions for what isn't switched on yet, most useful first. */
export function audioSuggestions({
  settings,
  mediaKind,
  fullLevelingPassages,
  estimateLufs,
}: SuggestionInput): AudioSuggestion[] {
  const out: AudioSuggestion[] = [];
  if (!settings.leveling.enabled) {
    const quiet = fullLevelingPassages.filter((p) => p.gainDb >= QUIET_PASSAGE_DB);
    if (quiet.length > 0) {
      const quietest = quiet.reduce((a, b) => (b.gainDb > a.gainDb ? b : a));
      out.push({
        kind: "level-voice",
        quietPassages: quiet.length,
        quietestDb: Math.round(quietest.gainDb),
        quietestAt: quietest.start,
        quietestEnd: quietest.end,
      });
    }
  }
  if (settings.loudnessTarget === "off" && estimateLufs !== null) {
    const target = recommendedLoudnessTarget(mediaKind);
    const changeDb = LOUDNESS_TARGETS[target] - estimateLufs;
    if (Math.abs(changeDb) >= LOUDNESS_SLACK_DB) {
      out.push({
        kind: "loudness-target",
        target,
        currentLufs: Math.round(estimateLufs * 10) / 10,
        changeDb: Math.round(changeDb * 10) / 10,
      });
    }
  }
  return out;
}
