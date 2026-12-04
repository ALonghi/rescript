"use client";

import { useEffect, type RefObject } from "react";
import { useEditorStore } from "@/lib/store";
import { selectGainCurve } from "@/lib/audio/derived";
import { pausesPlayRoomTone, selectFillCurves, selectPauseTone } from "@/lib/audio/cleanupDerived";
import { selectEditClock, selectPlacedInsertions, selectSequence } from "@/lib/editPlan";
import { continues, heldPause, holdTone, locate, startsShowing } from "@/lib/sequencePlayback";
import { cleanupPreviewActive, tickCleanupPreview } from "@/lib/audio/previewCleanup";
import {
  attachPreviewGraph,
  previewGraphFor,
  resumePreviewAudio,
  schedulePreviewGain,
  type PreviewFrame,
} from "@/lib/audio/previewGain";
import type { PlayerSpot, TickFollower } from "./useSequencePlayer";

type EditorState = ReturnType<typeof useEditorStore.getState>;

/**
 * Play the media element through the project's gain curve (leveling,
 * selection volume, mutes), so the preview sounds like the export, with room
 * tone through the pauses the edit adds. The Web Audio graph is only built
 * once the curve does something (see lib/audio/previewGain.ts for why); until
 * then playback is untouched. The preview has two elements
 * (hooks/useSequencePlayer.ts); each gets its own, and only the one showing
 * the edit fades out where its piece ends in a jump or a pause, and plays a
 * pause's room tone.
 *
 * The graph is built, and the audio context started, where playback starts:
 * inside the key press or click that starts it, since a browser may not let
 * audio start anywhere else. The store tells its subscribers synchronously,
 * so that's here too — and a pause plays nothing on the element, so for
 * playback that starts in one, there's no `play` to wait for.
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
    const needsGraph = (s: EditorState) =>
      selectGainCurve(s) !== null || cleanupPreviewActive(selectFillCurves(s), pausesPlayRoomTone(s));
    const start = (s: EditorState) => {
      if (needsGraph(s)) attachPreviewGraph(el);
      resumePreviewAudio();
    };
    const onPlay = () => start(useEditorStore.getState());
    el.addEventListener("play", onPlay);
    const unsubscribe = useEditorStore.subscribe((state, prev) => {
      // Playback starting here, a pause included (or handed over to this element).
      if (startsShowing(state, prev, el)) start(state);
      // Switched on mid-playback, through a pause too (the click on the switch is the gesture).
      else if (
        ((state.playing && state.videoEl === el) || !el.paused) &&
        !previewGraphFor(el) &&
        needsGraph(state) &&
        !needsGraph(prev)
      ) {
        start(state);
      }
    });

    let lastT: number | null = null;
    let lastAt = 0;
    const tick = (nowMs: number, at: PlayerSpot | null) => {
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
      const frame: PreviewFrame = { t, rate, playing, cutAt, inCut, jumped };
      // Through a pause (the element held on its frame): its room tone, until
      // its run of pauses ends, at the preview's speed (the element's is the
      // media's before it).
      if (heldPause(selectPlacedInsertions(s), s, el)) {
        const seq = selectSequence(s);
        // Where the player has it: the readout waits just before an end in a
        // hidden tab, and the fade has to land on the end, not a tick after.
        const spot = at && at.seq === seq ? at.spot : locate(seq, s, selectEditClock(s));
        if (spot) {
          const { level, left } = holdTone(seq, spot, selectPauseTone(s));
          const endsIn = left / (s.playbackRate || 1);
          frame.hold = { tone: level, endsIn, endsAt: nowMs + endsIn * 1000 };
        }
      }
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
