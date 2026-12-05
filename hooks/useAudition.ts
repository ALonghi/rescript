"use client";

import { useCallback } from "react";
import { create } from "zustand";
import { selectKeepRanges } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import { auditionLag, auditionVerdict, type AuditionFrame } from "@/components/audio/audioModel";

interface Audition {
  key: string;
  start: number;
  end: number;
  /** The element it plays on: only that one is ever paused. */
  media: HTMLMediaElement;
}

/** The one audition playing, if any; every Listen button reads it. */
const useAuditionStore = create<{ active: Audition | null }>(() => ({ active: null }));

/** How long play() may take to start before the audition gives up. */
const START_TIMEOUT_MS = 2000;

let frame = 0;

/** Stop tracking the audition, pausing its playback when it reached its end. */
function finish(pause: boolean) {
  cancelAnimationFrame(frame);
  frame = 0;
  const media = useAuditionStore.getState().active?.media;
  if (pause && media && !media.paused) media.pause();
  useAuditionStore.setState({ active: null });
}

/**
 * Play [start, end) of the media and pause at its end. Starting another
 * audition replaces this one; pausing, seeking elsewhere or switching project
 * ends it without touching playback (the preview still skips cuts and
 * applies the gain curve, so it sounds as it will export).
 */
export function startAudition(key: string, start: number, end: number): void {
  const s = useEditorStore.getState();
  const media = s.videoEl;
  if (!media) return;
  cancelAnimationFrame(frame);
  const audition: Audition = { key, start, end, media };
  useAuditionStore.setState({ active: audition });
  s.seekTo(start, { play: true });
  media.play().catch(() => {
    if (useAuditionStore.getState().active === audition) finish(false);
  });

  const startedAt = performance.now();
  let playing = false;
  // What the next frame's verdict measures from (see AuditionFrame).
  let prev: number | null = null;
  let prevAt = startedAt;
  let lagS = 0;
  const tick = () => {
    if (useAuditionStore.getState().active !== audition) return;
    const st = useEditorStore.getState();
    const now = performance.now();
    if (st.videoEl !== media) return finish(false);
    if (!playing) {
      // play() resolves a few frames later; until then a paused element is no
      // verdict, and its clock can't have started.
      if (media.paused) {
        if (now - startedAt > START_TIMEOUT_MS) return finish(false);
        prevAt = now;
        frame = requestAnimationFrame(tick);
        return;
      }
      playing = true;
    }
    const t = media.currentTime;
    const f: AuditionFrame = {
      prev,
      t,
      elapsedS: (now - prevAt) / 1000,
      rate: media.playbackRate || 1,
      paused: media.paused,
      lagS,
      keep: selectKeepRanges(st),
    };
    const verdict = auditionVerdict(audition, f);
    if (verdict !== "playing") return finish(verdict === "ended");
    prev = t;
    prevAt = now;
    lagS = auditionLag(audition, f);
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
}

export function stopAudition(): void {
  if (useAuditionStore.getState().active) finish(true);
}

/**
 * A Listen button's view of the audition: whether its stretch is the one
 * playing, and a toggle that plays it (stopping any other) or stops it.
 */
export function useAudition(key: string) {
  const playing = useAuditionStore((s) => s.active?.key === key);
  const toggle = useCallback(
    (start: number, end: number) => {
      if (useAuditionStore.getState().active?.key === key) stopAudition();
      else startAudition(key, start, end);
    },
    [key]
  );
  return { playing, toggle };
}
