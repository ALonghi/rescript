"use client";

import { useEffect, type RefObject } from "react";
import { useEditorStore } from "@/lib/store";
import { selectGainCurve } from "@/lib/audio/derived";
import { pausesPlayRoomTone, selectFillCurves, selectPauseTone } from "@/lib/audio/cleanupDerived";
import { selectEditClock, selectPlacedInsertions, selectSequence } from "@/lib/editPlan";
import { continues, heldPause, locate } from "@/lib/sequencePlayback";
import { cleanupPreviewActive, tickCleanupPreview } from "@/lib/audio/previewCleanup";
import {
  attachPreviewGraph,
  previewGraphFor,
  resumePreviewAudio,
  schedulePreviewGain,
} from "@/lib/audio/previewGain";
import type { TickFollower } from "./useSequencePlayer";

/**
 * Play the media element through the project's gain curve (leveling,
 * selection volume, mutes), so the preview sounds like the export, with room
 * tone through the pauses the edit adds. The Web Audio graph is only built
 * once the curve does something, from a `play` (see lib/audio/previewGain.ts
 * for why); until then playback is untouched. The preview has two elements
 * (hooks/useSequencePlayer.ts); each gets its own, and only the one showing
 * the edit fades out where its piece ends in a jump or a pause, and plays a
 * pause's room tone.
 *
 * It runs on the player's clock (`onTick`: right after each of its ticks),
 * not on animation frames of its own: a hidden tab has none, and the player
 * still holds and ends pauses there, so room tone has to come and go with
 * them, and a clean-up render parked through a pause has to start again.
 */
export function usePreviewAudio(
  mediaRef: RefObject<HTMLMediaElement | null>,
  mediaUrl: string | null,
  onTick: (follow: TickFollower) => () => void
) {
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

    let lastT: number | null = null;
    let lastAt = 0;
    const tick = (nowMs: number) => {
      const graph = previewGraphFor(el);
      if (!graph) return;
      const s = useEditorStore.getState();
      const t = el.currentTime;
      const rate = el.playbackRate || 1;
      const playing = !el.paused;
      // A jump: the time moved further (or backwards) than playback explains.
      const expected = lastT === null ? t : lastT + ((nowMs - lastAt) / 1000) * rate;
      const jumped = playing && lastT !== null && Math.abs(t - expected) > 0.08 * Math.max(1, rate);
      lastT = t;
      lastAt = nowMs;
      // Where what this element plays stops: its piece's end, unless the next piece carries on from it.
      let cutAt: number | null = null;
      if (playing && s.videoEl === el) {
        const seq = selectSequence(s);
        const spot = locate(seq, s, selectEditClock(s));
        const piece = spot ? seq.pieces[spot.index] : null;
        if (piece?.kind === "media" && !continues(piece, seq.pieces[spot!.index + 1]) && piece.end < s.duration - 0.05) {
          cutAt = piece.end;
        }
      }
      const inCut = false;
      // Through a pause (the element held on its point): its room tone.
      const pause = heldPause(selectPlacedInsertions(s), s, el);
      const holdTone = pause ? (selectPauseTone(s)(pause.point) ?? 0) : undefined;
      const frame = { t, rate, playing, cutAt, inCut, jumped, ...(holdTone !== undefined ? { holdTone } : {}) };
      schedulePreviewGain(graph, selectGainCurve(s), frame);
      tickCleanupPreview(el, graph, frame, selectFillCurves(s));
    };
    const stopTicking = onTick(tick);
    return () => {
      stopTicking();
      el.removeEventListener("play", onPlay);
      unsubscribe();
    };
    // The element changes with the media (video ↔ audio, another project).
  }, [mediaRef, mediaUrl, onTick]);
}
