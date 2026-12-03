/**
 * The clean-up tools' slice of the editor store: voice clarity, noise
 * reduction, centring a one-sided recording, what fills a mute, bleeps,
 * shortening pauses, and acting on the audio check.
 *
 * The settings live in the audio slice's `audioSettings.cleanup`, so they're
 * saved with the project like the rest of the audio settings. This slice
 * holds what isn't saved: the per-channel scan taken during extraction and
 * the state of the preview render. Everything derived is in
 * lib/audio/cleanupDerived.ts.
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import type { AudioFix } from "../audio/audioCheck";
import type { ChannelStats } from "../audio/channelScan";
import { clampAmount, type AmountSetting, type CleanupSettings, type MuteFill } from "../audio/cleanupSettings";
import { recommendedLoudnessTarget } from "../audio/suggestions";
import { findLongPauses } from "../silences";
import { labelled } from "./history";

/** Where the preview's rendered clean-up track stands (lib/audio/previewRender.ts). */
export interface CleanupPreviewState {
  /**
   * `off`: nothing to render, playback uses the media. `rendering`: the
   * current settings are being rendered (playback keeps the last render, or
   * the media). `ready`: playback is the current settings. `error`: the
   * render failed; playback uses the media.
   */
  status: "off" | "rendering" | "ready" | "error";
  /** 0–1 while rendering; null when unknown. */
  progress: number | null;
}

export interface CleanupSlice {
  /** The source's per-channel scan, from extraction. Null until then, or when it couldn't be read. */
  channelStats: ChannelStats[] | null;
  cleanupPreview: CleanupPreviewState;
  /**
   * How much the clean-up changes loudness beyond centring, LU, as measured
   * on the preview render (lib/audio/previewRender.ts); null when unknown or
   * nothing is cleaned up. The loudness estimate adds it.
   */
  cleanupLoudnessShiftDb: number | null;

  setChannelStats: (stats: ChannelStats[] | null) => void;
  /** Switch clarity on or off and/or set its amount (0–1). */
  setClarity: (change: Partial<AmountSetting>) => void;
  /** Switch noise reduction on or off and/or set its amount (0–1). */
  setDenoise: (change: Partial<AmountSetting>) => void;
  setCentre: (on: boolean) => void;
  setMuteFill: (fill: MuteFill) => void;
  setCleanupPreview: (state: CleanupPreviewState) => void;
  setCleanupLoudnessShift: (db: number | null) => void;
  /**
   * Bleep the words `wordIds` (mute them with a tone over the mute), or take
   * the bleep and mute off again. One undo step.
   */
  setWordsBleeped: (wordIds: number[], bleeped: boolean) => void;
  /**
   * Shorten every pause longer than `longerThan` seconds to `target`
   * (lib/silences.ts). One undo step; returns how many pauses changed.
   */
  shortenPauses: (longerThan: number, target: number) => number;
  /** Switch on what an audio-check finding recommends. */
  applyAudioFix: (fix: AudioFix) => void;
}

/** Unsaved state for a fresh or newly opened project (spread by `loadVideo`, `openProject`, `reset`). */
export const CLEANUP_INITIAL: Pick<CleanupSlice, "channelStats" | "cleanupPreview" | "cleanupLoudnessShiftDb"> = {
  channelStats: null,
  cleanupPreview: { status: "off", progress: null },
  cleanupLoudnessShiftDb: null,
};

/**
 * `onChange` runs after every saved change (the store passes its autosave
 * scheduler).
 */
export function createCleanupSlice(
  onChange: () => void
): StateCreator<EditorState, [], [], CleanupSlice> {
  return (set, get) => {
    const update = (next: Partial<CleanupSettings>) => {
      const audioSettings = get().audioSettings;
      const cleanup = { ...audioSettings.cleanup, ...next };
      if (JSON.stringify(cleanup) === JSON.stringify(audioSettings.cleanup)) return;
      set({ audioSettings: { ...audioSettings, cleanup } });
      onChange();
    };
    const amount = (current: AmountSetting, change: Partial<AmountSetting>): AmountSetting => ({
      enabled: change.enabled ?? current.enabled,
      amount: change.amount === undefined ? current.amount : clampAmount(change.amount, current.amount),
    });

    return {
      ...CLEANUP_INITIAL,
      setChannelStats: (channelStats) => set({ channelStats }),
      setClarity: (change) => update({ clarity: amount(get().audioSettings.cleanup.clarity, change) }),
      setDenoise: (change) => update({ denoise: amount(get().audioSettings.cleanup.denoise, change) }),
      setCentre: (centre) => update({ centre }),
      setMuteFill: (muteFill) => update({ muteFill }),
      setCleanupPreview: (cleanupPreview) => {
        const current = get().cleanupPreview;
        if (current.status === cleanupPreview.status && current.progress === cleanupPreview.progress) return;
        set({ cleanupPreview });
      },
      setCleanupLoudnessShift: (db) => {
        if (get().cleanupLoudnessShiftDb !== db) set({ cleanupLoudnessShiftDb: db });
      },
      setWordsBleeped: (wordIds, bleeped) => {
        get().setWordsVolume(wordIds, bleeped ? { gainDb: 0, muted: true, bleep: true } : { gainDb: 0, muted: false });
      },
      shortenPauses: (longerThan, target) => {
        const s = get();
        const pauses = findLongPauses(s.words, s.duration, s.manualCuts, longerThan, target);
        if (pauses.length > 0) labelled("history.shortenPauses", () => s.cutRanges(pauses.flatMap((p) => p.cuts)));
        return pauses.length;
      },
      applyAudioFix: (fix) => {
        const s = get();
        if (fix.tool === "centre") s.setCentre(true);
        else if (fix.tool === "denoise") s.setDenoise({ enabled: true, amount: fix.amount });
        else s.setLoudnessTarget(recommendedLoudnessTarget(s.mediaKind));
      },
    };
  };
}
