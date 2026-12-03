"use client";

import { create } from "zustand";
import type { AudioSettings } from "@/lib/audio/settings";

interface AudioPanelState {
  /** The audio panel (hanging off the transcript bar) is open. */
  open: boolean;
  /**
   * The settings "Enhance voice" replaced, so its Undo can put them back.
   * Settings changes aren't undo steps (⌘Z), so the panel offers this one
   * itself, until it closes.
   */
  beforeEnhance: AudioSettings | null;
  setOpen: (open: boolean) => void;
  rememberBeforeEnhance: (settings: AudioSettings | null) => void;
  /** Leaving the project: close the panel and forget the undo. */
  reset: () => void;
}

/**
 * UI state of the audio panel, shared so the Export dialog's "Edit audio" can
 * hand over to it and the transcript knows when to show leveling on its
 * words. Not project state: the audio settings live in the editor store.
 */
export const useAudioPanel = create<AudioPanelState>((set) => ({
  open: false,
  beforeEnhance: null,
  setOpen: (open) => set(open ? { open } : { open, beforeEnhance: null }),
  rememberBeforeEnhance: (beforeEnhance) => set({ beforeEnhance }),
  reset: () => set({ open: false, beforeEnhance: null }),
}));
