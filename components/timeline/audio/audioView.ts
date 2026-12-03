"use client";

import { create } from "zustand";
import { selectGainCurve } from "@/lib/audio/derived";
import type { GainCurve } from "@/lib/audio/envelope";
import { useEditorStore } from "@/lib/store";
import type { ChangeTarget, GroupTarget } from "./changes";

interface AudioViewState {
  /** The change (or gathered mark) the popover is open on. */
  target: ChangeTarget | null;
  /** The element pressed to open it: where focus goes back to. */
  opener: HTMLElement | null;
  /** The gathered mark a change was picked from, to go back to. */
  back: GroupTarget | null;
  /**
   * The changes hidden from the track: no marks, and the waveform drawn as
   * recorded. A view setting for this session, not saved with the project
   * or remembered: the timeline opens showing what you'll hear.
   */
  hidden: boolean;
}

/**
 * How the timeline shows the volume changes, apart from the changes
 * themselves (those are in the editor store): the one popover open on a
 * change, and whether they show at all. The mark the popover hangs from
 * carries `data-audio-open`: marks re-render under new keys as an edit
 * replaces their region, so the popover finds its anchor by that.
 */
export const useAudioView = create<AudioViewState>(() => ({
  target: null,
  opener: null,
  back: null,
  hidden: false,
}));

export function openChange(target: ChangeTarget, opener: HTMLElement | null, back: GroupTarget | null = null): void {
  useAudioView.setState({ target, opener, back });
}

export function closeChange(): void {
  if (useAudioView.getState().target) useAudioView.setState({ target: null, opener: null, back: null });
}

/** Open `target`, or close the popover if it already hangs from `opener`. */
export function toggleChange(target: ChangeTarget, opener: HTMLElement): void {
  const s = useAudioView.getState();
  if (s.target && (s.opener === opener || opener.hasAttribute("data-audio-open"))) closeChange();
  else openChange(target, opener);
}

/** Hide the changes from the track, or show them again. Hiding closes the popover with the marks. */
export function setChangesHidden(hidden: boolean): void {
  if (hidden) closeChange();
  useAudioView.setState({ hidden });
}

/**
 * The timeline toolbar's audio control (`data-audio-changes`): where focus
 * goes when the mark a popover hung from is gone, as after Reset.
 */
export function findChangesControl(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-audio-changes]");
}

/** The gain the timeline draws the waveform with: what you'll hear, or null (the recording) while the changes are hidden. */
export function useHeardGain(): GainCurve | null {
  const curve = useEditorStore(selectGainCurve);
  const hidden = useAudioView((s) => s.hidden);
  return hidden ? null : curve;
}
