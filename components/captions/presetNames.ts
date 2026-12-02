import type { CaptionPresetId } from "@/lib/captionStyle";
import type { MessageKey, Translate } from "@/lib/i18n";

/** i18n keys for each caption preset's name (`captions.preset.<id>`). */
export const CAPTION_PRESET_NAME_KEYS = {
  classic: "captions.preset.classic",
  boxed: "captions.preset.boxed",
  spotlight: "captions.preset.spotlight",
  karaoke: "captions.preset.karaoke",
  elegant: "captions.preset.elegant",
} as const satisfies Record<CaptionPresetId, MessageKey>;

/** …and its one-line description (`captions.preset.<id>.description`). */
export const CAPTION_PRESET_DESCRIPTION_KEYS = {
  classic: "captions.preset.classic.description",
  boxed: "captions.preset.boxed.description",
  spotlight: "captions.preset.spotlight.description",
  karaoke: "captions.preset.karaoke.description",
  elegant: "captions.preset.elegant.description",
} as const satisfies Record<CaptionPresetId, MessageKey>;

export function captionPresetName(t: Translate, id: CaptionPresetId): string {
  return t(CAPTION_PRESET_NAME_KEYS[id]);
}
