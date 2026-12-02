import type { CaptionPresetId } from "@/lib/captionStyle";
import type { MessageKey, Translate } from "@/lib/i18n";

/** i18n keys for each caption preset's name (`captions.preset.<id>`). */
export const CAPTION_PRESET_NAME_KEYS = {
  classic: "captions.preset.classic",
  boxed: "captions.preset.boxed",
  elegant: "captions.preset.elegant",
  spotlight: "captions.preset.spotlight",
  karaoke: "captions.preset.karaoke",
  pop: "captions.preset.pop",
} as const satisfies Record<CaptionPresetId, MessageKey>;

export function captionPresetName(t: Translate, id: CaptionPresetId): string {
  return t(CAPTION_PRESET_NAME_KEYS[id]);
}
