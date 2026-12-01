import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import {
  CAPTION_PRESETS,
  DEFAULT_CAPTION_SETTINGS,
  type CaptionPresetId,
  type CaptionSettings,
  type CaptionStyle,
} from "../captionStyle";

/** The project's burned-in caption settings and the actions that change them. */
export interface CaptionsSlice {
  /**
   * Burned-in captions for this project: on/off, the preset they started
   * from and the (possibly tweaked) style. Saved with the project; changing
   * them is not an undoable edit.
   */
  captions: CaptionSettings;
  /** Turn burned-in captions (and the preview overlay) on or off. */
  setCaptionsEnabled: (enabled: boolean) => void;
  /**
   * Switch to a preset: its own style, or `style` (that preset's earlier
   * tweaks) when given — one change, one save.
   */
  applyCaptionPreset: (preset: CaptionPresetId, style?: CaptionStyle) => void;
  /** Change some style fields, keeping the preset it started from. */
  updateCaptionStyle: (patch: Partial<CaptionStyle>) => void;
}

/** The slice's state for a fresh project (spread by `loadVideo` / `reset`). */
export const CAPTIONS_INITIAL: Pick<CaptionsSlice, "captions"> = {
  captions: DEFAULT_CAPTION_SETTINGS,
};

/**
 * `onChange` runs after every change (the store passes its autosave
 * scheduler), so caption choices are saved like any other project edit.
 */
export function createCaptionsSlice(
  onChange: () => void
): StateCreator<EditorState, [], [], CaptionsSlice> {
  return (set, get) => ({
    ...CAPTIONS_INITIAL,
    setCaptionsEnabled: (enabled) => {
      if (get().captions.enabled === enabled) return;
      set((s) => ({ captions: { ...s.captions, enabled } }));
      onChange();
    },
    applyCaptionPreset: (preset, style) => {
      set((s) => ({
        captions: { ...s.captions, preset, style: style ?? CAPTION_PRESETS[preset] },
      }));
      onChange();
    },
    updateCaptionStyle: (patch) => {
      set((s) => ({ captions: { ...s.captions, style: { ...s.captions.style, ...patch } } }));
      onChange();
    },
  });
}
