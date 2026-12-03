/**
 * The playback slice of the editor store: the media element, where it is,
 * whether it plays and how fast, and where the playhead is inside a pause
 * the edit adds. A pause has no media of its own: playing one holds the
 * element on the pause's point while `playing` stays true, and the hold
 * itself runs in the preview's playback loop (hooks/usePausePlayback.ts).
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import { cutRangeAt, getCutRanges, PLAYHEAD_EPSILON_S } from "../edits";
import {
  applyPlaybackRate,
  DEFAULT_PLAYBACK_RATE,
  sameRate,
  savePlaybackRatePreference,
  snapPlaybackRate,
  stepPlaybackRate as stepPlaybackRateValue,
} from "../playbackRate";

/** One press of the `<` / `>` speed shortcuts. */
export type PlaybackRateNudge = {
  /** Increases with every press; 0 until the first. */
  seq: number;
  /** -1 = slower (`<`), 1 = faster (`>`). */
  direction: -1 | 1;
  /** The press hit the slowest / fastest end, so the speed didn't change. */
  blocked: boolean;
};

/** The playhead inside a pause: which one, and how far in (seconds). */
export interface PausePlayhead {
  id: number;
  offset: number;
}

export interface PlaybackSlice {
  /** The media element's time (original seconds). Inside a pause, the pause's point. */
  currentTime: number;
  /** Playing, the media or a pause (while a pause plays, the element itself is paused). */
  playing: boolean;
  videoEl: HTMLMediaElement | null;
  /**
   * Preview playback speed, always one of `PLAYBACK_RATES` (1 = normal). Kept
   * across projects and visits; never affects export.
   */
  playbackRate: number;
  /** The latest `<` / `>` press, so the preview and speed control can answer it. */
  playbackRateNudge: PlaybackRateNudge;
  /** Where the playhead is inside a pause, or null when it's on the media. */
  pausePlayhead: PausePlayhead | null;

  setCurrentTime: (t: number) => void;
  /** Move the playhead to a media time (out of any pause). */
  seekTo: (t: number) => void;
  /** Put the playhead `offset` seconds into pause `id`, which plays at media time `point`. */
  seekToPause: (id: number, point: number, offset: number) => void;
  /** The playback loop's report of where a playing pause is (or that it ended). */
  setPausePlayhead: (playhead: PausePlayhead | null) => void;
  /** From the media element's own play / pause events. */
  setPlaying: (p: boolean) => void;
  setVideoEl: (el: HTMLMediaElement | null) => void;
  /** Snapped to the nearest offered speed, applied to the media element, and persisted. */
  setPlaybackRate: (rate: number) => void;
  /**
   * The `<` / `>` shortcuts: one offered speed slower (-1) or faster (1). A press
   * at either end changes nothing but is still recorded as a (blocked) nudge.
   */
  stepPlaybackRate: (direction: -1 | 1) => void;
  /** Play/pause, skipping out of cut ranges and restarting from the start if parked at the end. */
  togglePlayback: () => void;
}

/** Where a new or reopened project starts (spread by `loadVideo`, `openProject`, `reset`). */
export const PLAYBACK_RESET: Pick<PlaybackSlice, "currentTime" | "playing" | "pausePlayhead"> = {
  currentTime: 0,
  playing: false,
  pausePlayhead: null,
};

export const createPlaybackSlice: StateCreator<EditorState, [], [], PlaybackSlice> = (set, get) => ({
  ...PLAYBACK_RESET,
  videoEl: null,
  playbackRate: DEFAULT_PLAYBACK_RATE,
  playbackRateNudge: { seq: 0, direction: 1, blocked: false },

  setCurrentTime: (currentTime) => set({ currentTime }),
  seekTo: (time) => {
    const media = get().videoEl;
    if (media) media.currentTime = time;
    // Jumping elsewhere ends an audition; it would otherwise stop mid-sentence.
    set({ currentTime: time, retakePreview: null, pausePlayhead: null });
  },
  seekToPause: (id, point, offset) => {
    const media = get().videoEl;
    // The playback loop holds the element there; a playing one is paused for it.
    set({ currentTime: point, retakePreview: null, pausePlayhead: { id, offset: Math.max(0, offset) } });
    if (media) {
      if (!media.paused) media.pause();
      media.currentTime = point;
    }
  },
  setPausePlayhead: (pausePlayhead) => set({ pausePlayhead }),
  setPlaying: (playing) => {
    // The element pausing to hold a pause doesn't stop playback.
    if (!playing && get().playing && get().pausePlayhead) return;
    set({ playing });
  },
  setVideoEl: (videoEl) => {
    if (videoEl) applyPlaybackRate(videoEl, get().playbackRate);
    set({ videoEl });
  },
  setPlaybackRate: (rate) => {
    const playbackRate = snapPlaybackRate(rate);
    const media = get().videoEl;
    if (media) applyPlaybackRate(media, playbackRate);
    if (sameRate(playbackRate, get().playbackRate)) return;
    set({ playbackRate });
    savePlaybackRatePreference(playbackRate);
  },
  stepPlaybackRate: (direction) => {
    const { playbackRate: current, playbackRateNudge: last, videoEl } = get();
    const playbackRate = stepPlaybackRateValue(current, direction);
    const blocked = sameRate(playbackRate, current);
    if (videoEl) applyPlaybackRate(videoEl, playbackRate);
    if (!blocked) savePlaybackRatePreference(playbackRate);
    // One update, so whoever answers the nudge already sees the new speed.
    // Recorded even at either end: the press still deserves an answer.
    set({
      playbackRate,
      playbackRateNudge: { seq: last.seq + 1, direction, blocked },
    });
  },
  togglePlayback: () => {
    const s = get();
    const media = s.videoEl;
    if (!media) return;
    if (s.retakePreview) set({ retakePreview: null });
    // In a pause the element is held: playing it is the flag alone, which
    // the playback loop follows.
    if (s.pausePlayhead) {
      set({ playing: !s.playing });
      return;
    }
    if (media.paused) {
      const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
      const cut = cutRangeAt(media.currentTime, cuts);
      if (cut) media.currentTime = cut.end + PLAYHEAD_EPSILON_S;
      if (media.currentTime >= media.duration - 0.05) media.currentTime = 0;
      void media.play();
    } else {
      media.pause();
    }
  },
});
