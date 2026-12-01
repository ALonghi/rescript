"use client";

import { useEffect, useRef } from "react";
import { useEditorStore, type PlaybackRateNudge } from "@/lib/store";

/**
 * Calls `onNudge` for every `<` / `>` speed press made while the caller is
 * mounted (presses from before, e.g. in a previous project, are not news).
 * Runs outside render, so feedback can be driven imperatively — restarting
 * an animation, scheduling a hide — without re-rendering for each press.
 */
export function usePlaybackRateNudge(onNudge: (nudge: PlaybackRateNudge) => void) {
  const callback = useRef(onNudge);
  useEffect(() => {
    callback.current = onNudge;
  });
  useEffect(
    () =>
      useEditorStore.subscribe((state, prev) => {
        if (state.playbackRateNudge !== prev.playbackRateNudge) {
          callback.current(state.playbackRateNudge);
        }
      }),
    []
  );
}

/** True when the user asked the OS for less motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * A short sideways knock toward the end the press ran into — the "can't go
 * further" answer. Skipped under reduced motion.
 */
export function knock(el: HTMLElement | null, direction: -1 | 1): void {
  if (!el || prefersReducedMotion()) return;
  const d = direction * 3;
  el.animate(
    [
      { transform: "translateX(0)" },
      { transform: `translateX(${d}px)` },
      { transform: `translateX(${-d * 0.5}px)` },
      { transform: "translateX(0)" },
    ],
    { duration: 260, easing: "cubic-bezier(0.23, 1, 0.32, 1)" }
  );
}
