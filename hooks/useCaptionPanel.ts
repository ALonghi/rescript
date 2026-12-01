"use client";

import { create } from "zustand";
import type { CaptionPresetId, CaptionStyle } from "@/lib/captionStyle";

interface CaptionPanelState {
  /** The editor's caption panel (next to the preview) is open. */
  open: boolean;
  /** Its "Customize" section is expanded; kept across opens. */
  customizeOpen: boolean;
  /**
   * Tweaked styles of presets the user has switched away from, so going back
   * to one restores the tweaks instead of losing them (caption changes can't
   * be undone). Session only, for the open project.
   */
  tweaks: Partial<Record<CaptionPresetId, CaptionStyle>>;
  setOpen: (open: boolean) => void;
  setCustomizeOpen: (open: boolean) => void;
  /** Keep `style` as `preset`'s tweaks, or forget them with null. */
  rememberTweaks: (preset: CaptionPresetId, style: CaptionStyle | null) => void;
  /** Leaving the project: close the panel, forget the tweaks. */
  reset: () => void;
}

/**
 * UI state of the caption panel, shared so the Export dialog's "Edit style"
 * can hand over to it. Not project state: the caption settings themselves
 * live in the editor store and are saved with the project.
 */
export const useCaptionPanel = create<CaptionPanelState>((set) => ({
  open: false,
  customizeOpen: false,
  tweaks: {},
  setOpen: (open) => set({ open }),
  setCustomizeOpen: (customizeOpen) => set({ customizeOpen }),
  rememberTweaks: (preset, style) =>
    set((s) => {
      const tweaks = { ...s.tweaks };
      if (style) tweaks[preset] = style;
      else delete tweaks[preset];
      return { tweaks };
    }),
  reset: () => set({ open: false, tweaks: {} }),
}));
