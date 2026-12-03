"use client";

import { useRef } from "react";
import { selectPlacedInsertions } from "@/lib/editPlan";
import type { PlacedInsertion } from "@/lib/insertions";
import { pausesAt, pausesCrossed, playbackJumped, queueAt, queuePosition } from "@/lib/pausePlayback";
import { useEditorStore, type PausePlayhead } from "@/lib/store";
import { resumePreviewAudio } from "@/lib/audio/previewGain";

interface Hold {
  queue: PlacedInsertion[];
  point: number;
  /** Queue position (seconds) it started from, and when (performance.now()). */
  from: number;
  startedAt: number;
  /** The playhead this hold last reported; anything else in the store moved it. */
  written: PausePlayhead;
}

/**
 * Plays the pauses an edit adds (lib/pausePlayback.ts), from the preview's
 * playback loop: `tick` runs every frame ahead of the cut skipping and
 * returns true while it's holding the media. Hides:
 * - noticing a pause as playback reaches it (not after a seek or cut skip,
 *   and including one right where play was pressed), then pausing the
 *   element on the pause's point and running the pause on the clock, at the
 *   playback speed, reporting where it is as the store's `pausePlayhead`;
 * - following the store: pausing (Space) freezes the pause where it is,
 *   playing resumes it, a seek out of it plays the media from there, a seek
 *   into another restarts there;
 * - carrying on afterwards from the point without stepping into the same
 *   pause again, and stopping instead at the end of the media.
 */
export function usePausePlayback() {
  const ref = useRef({
    hold: null as Hold | null,
    lastT: null as number | null,
    lastAt: 0,
    wasPaused: true,
    /** The element was started by a hold ending, not by the user. */
    resumed: false,
  });

  const tick = (media: HTMLMediaElement, now: number): boolean => {
    const st = ref.current;
    const s = useEditorStore.getState();
    const placed = selectPlacedInsertions(s);

    const start = (queue: PlacedInsertion[], from: number) => {
      const at = queueAt(queue, from) ?? { id: queue[0].id, offset: 0 };
      const point = queue[0].point;
      st.hold = { queue, point, from, startedAt: now, written: at };
      // Reported before the element pauses, so that doesn't stop playback.
      useEditorStore.setState({ pausePlayhead: at, currentTime: point });
      if (!media.paused) media.pause();
      if (Math.abs(media.currentTime - point) > 1e-3) media.currentTime = point;
      resumePreviewAudio();
    };

    if (st.hold) {
      const hold = st.hold;
      if (!s.playing) {
        // Paused (Space): the pause stays where it got to.
        st.hold = null;
        return true;
      }
      if (s.pausePlayhead === hold.written) {
        const position = hold.from + ((now - hold.startedAt) / 1000) * (media.playbackRate || 1);
        const at = queueAt(hold.queue, position);
        if (at) {
          hold.written = at;
          s.setPausePlayhead(at);
          return true;
        }
        // Over: carry on from the point, unless that's the end of the media.
        st.hold = null;
        st.lastT = hold.point;
        st.lastAt = now;
        s.setPausePlayhead(null);
        if (hold.point >= media.duration - 0.05) {
          s.setPlaying(false);
        } else {
          st.resumed = true;
          void media.play();
        }
        return false;
      }
      // Moved by someone else: out of the pause, or into another.
      st.hold = null;
      if (!s.pausePlayhead) {
        st.lastT = media.currentTime;
        st.lastAt = now;
        st.resumed = true;
        void media.play();
        return false;
      }
    }

    if (s.playing && s.pausePlayhead) {
      // Play pressed inside a pause, or a seek into one while playing.
      const { id, offset } = s.pausePlayhead;
      const pause = placed.find((p) => p.id === id);
      if (!pause) {
        s.setPausePlayhead(null);
        return false;
      }
      const queue = pausesAt(placed, pause.point);
      start(queue, queuePosition(queue, id, offset));
      return true;
    }

    const t = media.currentTime;
    // Playing, or just played into the end (a pause right there still plays).
    if (!media.paused || (media.ended && !st.wasPaused)) {
      const rate = media.playbackRate || 1;
      // Pressing play right on a pause's point plays the pause first.
      const fresh = st.wasPaused && !st.resumed;
      const from =
        fresh || st.lastT === null
          ? t - 1e-3
          : playbackJumped(st.lastT, t, (now - st.lastAt) / 1000, rate)
            ? t
            : st.lastT;
      st.resumed = false;
      st.lastT = t;
      st.lastAt = now;
      st.wasPaused = media.paused;
      const crossed = placed.length > 0 ? pausesCrossed(placed, from, t) : [];
      if (crossed.length > 0 && (s.playing || media.ended)) {
        start(crossed, 0);
        if (media.ended) useEditorStore.setState({ playing: true });
        return true;
      }
      return false;
    }
    st.wasPaused = true;
    st.lastT = t;
    st.lastAt = now;
    return false;
  };

  return tick;
}
