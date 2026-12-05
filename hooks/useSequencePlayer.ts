"use client";

import { useEffect, useMemo, useRef, type SyntheticEvent } from "react";
import { unplan } from "@/lib/prerollTimer";
import { countOnScreen, pageHidden, pageShown, type Slot } from "@/lib/previewElements";
import {
  attachBridge,
  attachElement,
  attachStill,
  elementEmptied,
  elementPaused,
  elementPlayed,
  hiddenWakeMs,
  newPlayer,
  playerSpot,
  tick,
  type PlayerSpot,
  type PlayerState,
} from "@/lib/previewPlayer";
import { frameGap, noteFrame } from "@/lib/standbyPicture";
import { wakeAfter } from "@/lib/wakeTimer";

export type { PlayerSpot };

/**
 * Something that runs right after each of the player's ticks, at its time
 * (performance.now()), told where playback is (null when it isn't playing a
 * sequence) — not the store's readout, which waits just before an end in a
 * hidden tab.
 */
export type TickFollower = (now: number, at: PlayerSpot | null) => void;

/**
 * Plays the edit in the preview: runs its player (lib/previewPlayer.ts) a
 * step at a time. Hides:
 * - when it steps: every animation frame while the tab shows (each one's
 *   interval measures the display's vsync, and counts the picture's time on
 *   screen), and in a hidden tab, which has none, on a worker's timer
 *   (lib/wakeTimer.ts) at the next thing to do; at once when the tab is
 *   hidden or shown again;
 * - the elements' refs and media events, stable across renders, handed to
 *   the player.
 * `attach(slot)` gives each element's ref, `bridge` the canvas's that bridges
 * a cut's first frame (lib/pictureBridge.ts), `still` the one the stopped
 * picture is held on over a start (lib/stoppedStill.ts); `events` its play /
 * pause / new media handlers; `onTick` runs something after every tick, on the same
 * clock — the preview's audio, which has to follow pauses in a hidden tab too.
 */
export function useSequencePlayer() {
  const ref = useRef<PlayerState>(newPlayer());
  const followers = useRef(new Set<TickFollower>());

  // The loop: animation frames while the tab shows, a worker's timer while it's hidden.
  useEffect(() => {
    const p = ref.current;
    const after = followers.current;
    let raf = 0;
    let cancelWake: (() => void) | null = null;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        raf = requestAnimationFrame(frame);
        return;
      }
      frameGap(p);
      cancelWake = wakeAfter(hiddenWakeMs(p, performance.now()), () => loop(performance.now()));
    };
    const loop = (now: number) => {
      cancelWake = null;
      try {
        tick(p, now);
        const at = playerSpot(p, now);
        for (const follow of after) follow(now, at);
      } finally {
        schedule();
      }
    };
    // An animation frame: its interval since the last one counts towards the vsync estimate.
    const frame = (now: number) => {
      noteFrame(p, now);
      countOnScreen(p);
      loop(now);
    };
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      cancelWake?.();
      frameGap(p);
      // What the page's last frame shows, drawn again first when it's shown (lib/previewElements.ts).
      if (document.visibilityState === "visible") pageShown(p);
      else pageHidden(p);
      loop(performance.now());
    };
    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      cancelWake?.();
      unplan(p);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Stable: the elements' ref callbacks and handlers mustn't change between renders.
  return useMemo(() => {
    const attach = (slot: Slot) => (el: HTMLMediaElement | null) => attachElement(ref.current, slot, el);
    const bridge = (canvas: HTMLCanvasElement | null) => attachBridge(ref.current, canvas);
    const still = (canvas: HTMLCanvasElement | null) => attachStill(ref.current, canvas);
    const events = {
      onPlay: (e: SyntheticEvent<HTMLMediaElement>) => elementPlayed(ref.current, e.currentTarget, e.timeStamp),
      onPause: (e: SyntheticEvent<HTMLMediaElement>) => elementPaused(ref.current, e.currentTarget),
      onEmptied: (e: SyntheticEvent<HTMLMediaElement>) => elementEmptied(ref.current, e.currentTarget),
    };
    /** Run `follow` after every tick from now on, on the player's clock; returns the unsubscribe. */
    const onTick = (follow: TickFollower) => {
      const all = followers.current;
      all.add(follow);
      return () => {
        all.delete(follow);
      };
    };
    return { attach, bridge, still, events, onTick };
  }, []);
}
