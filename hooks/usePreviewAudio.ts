"use client";

import { useEffect, type RefObject } from "react";
import { useEditorStore } from "@/lib/store";
import { selectGainCurve, selectKeepRanges } from "@/lib/audio/derived";
import { pausesPlayRoomTone, selectFillCurves, selectPauseTone } from "@/lib/audio/cleanupDerived";
import { selectPlacedInsertions } from "@/lib/editPlan";
import { cleanupPreviewActive, tickCleanupPreview } from "@/lib/audio/previewCleanup";
import {
  attachPreviewGraph,
  previewGraphFor,
  resumePreviewAudio,
  schedulePreviewGain,
} from "@/lib/audio/previewGain";

/**
 * Play the media element through the project's gain curve (leveling,
 * selection volume, mutes), so the preview sounds like the export, with room
 * tone through the pauses the edit adds. The Web Audio graph is only built
 * once the curve does something, from a `play` (see lib/audio/previewGain.ts
 * for why); until then playback is untouched.
 */
export function usePreviewAudio(mediaRef: RefObject<HTMLMediaElement | null>, mediaUrl: string | null) {
  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    const needsGraph = (s: ReturnType<typeof useEditorStore.getState>) =>
      selectGainCurve(s) !== null || cleanupPreviewActive(selectFillCurves(s), pausesPlayRoomTone(s));
    const active = () => needsGraph(useEditorStore.getState());
    const onPlay = () => {
      if (active()) attachPreviewGraph(el);
      resumePreviewAudio();
    };
    el.addEventListener("play", onPlay);
    // Switched on mid-playback (the click on the switch is the gesture).
    const unsubscribe = useEditorStore.subscribe((state, prev) => {
      if (el.paused || previewGraphFor(el)) return;
      if (needsGraph(state) && !needsGraph(prev)) onPlay();
    });

    let raf = 0;
    let lastT: number | null = null;
    let lastAt = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const graph = previewGraphFor(el);
      if (!graph) return;
      const s = useEditorStore.getState();
      const t = el.currentTime;
      const rate = el.playbackRate || 1;
      const playing = !el.paused;
      const nowMs = performance.now();
      // A jump: the time moved further (or backwards) than playback explains.
      const expected = lastT === null ? t : lastT + ((nowMs - lastAt) / 1000) * rate;
      const jumped = playing && lastT !== null && Math.abs(t - expected) > 0.08 * Math.max(1, rate);
      lastT = t;
      lastAt = nowMs;
      const keep = selectKeepRanges(s).find((r) => t >= r.start - 1e-3 && t < r.end);
      const cutAt = keep && keep.end < s.duration - 0.05 ? keep.end : null;
      const inCut = !keep && s.duration > 0 && t < s.duration - 0.05;
      // Through a pause (the element held on its point): its room tone.
      const hold = s.playing && s.pausePlayhead ? s.pausePlayhead.id : null;
      const pause = hold === null ? undefined : selectPlacedInsertions(s).find((p) => p.id === hold);
      const holdTone = pause ? (selectPauseTone(s)(pause.point) ?? 0) : undefined;
      const frame = { t, rate, playing, cutAt, inCut, jumped, ...(holdTone !== undefined ? { holdTone } : {}) };
      schedulePreviewGain(graph, selectGainCurve(s), frame);
      tickCleanupPreview(el, graph, frame, selectFillCurves(s));
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("play", onPlay);
      unsubscribe();
    };
    // The element changes with the media (video ↔ audio, another project).
  }, [mediaRef, mediaUrl]);
}
