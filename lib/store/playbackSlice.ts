/**
 * The playback slice of the editor store: the media element, where it is,
 * whether it plays and how fast, where the playhead is inside a pause or a
 * copy the edit adds, and a stretch to play (Play Around, Play Range). The
 * playing itself — following the edit's sequence across cuts, copies,
 * pauses and speed — is the preview's player (hooks/useSequencePlayer.ts);
 * this is the state it and everything else read and set.
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import { selectEditClock, selectPlacedInsertions, selectSequence } from "../editPlan";
import { selectShownTime } from "../pauseFrames";
import {
  applyPlaybackRate,
  DEFAULT_PLAYBACK_RATE,
  sameRate,
  savePlaybackRatePreference,
  snapPlaybackRate,
  stepPlaybackRate as stepPlaybackRateValue,
} from "../playbackRate";
import { aroundWindow, frameSeekTime, locate, playheadAt, spotAtEdited, spotEdited, type PlayWindow } from "../sequencePlayback";

/** One press of the `<` / `>` speed shortcuts. */
export type PlaybackRateNudge = {
  /** Increases with every press; 0 until the first. */
  seq: number;
  /** -1 = slower (`<`), 1 = faster (`>`). */
  direction: -1 | 1;
  /** The press hit the slowest / fastest end, so the speed didn't change. */
  blocked: boolean;
};

/** The playhead inside a pause or a copy: which one, and how far in (seconds of the edit). */
export interface InsertPlayhead {
  id: number;
  offset: number;
}

export interface PlaybackSlice {
  /**
   * The media element's time (original seconds): the frame on screen. Inside
   * a pause, its point; the element shows the frame the export holds there
   * (lib/pauseFrames.ts `selectShownTime`).
   */
  currentTime: number;
  /** Playing, the media or a pause (while a pause plays, the element itself is paused). */
  playing: boolean;
  /** The media element showing the edit now (the preview swaps between two at jumps). */
  videoEl: HTMLMediaElement | null;
  /**
   * Preview playback speed, always one of `PLAYBACK_RATES` (1 = normal). Kept
   * across projects and visits; never affects export.
   */
  playbackRate: number;
  /** The latest `<` / `>` press, so the preview and speed control can answer it. */
  playbackRateNudge: PlaybackRateNudge;
  /** Where the playhead is inside a pause or a copy, or null when it's on the recording's own track. */
  insertPlayhead: InsertPlayhead | null;
  /** A stretch being played (edited seconds): stop, or loop, at its end. Null for plain playback. */
  playWindow: PlayWindow | null;

  setCurrentTime: (t: number) => void;
  /** Move the playhead to a time of the recording (out of any pause or copy). */
  seekTo: (t: number) => void;
  /** Put the playhead `offset` seconds into pause or copy `id`. */
  seekToInsertion: (id: number, offset: number) => void;
  /** Move the playhead to edited second `e`: wherever the edit plays then. */
  seekToEdited: (e: number) => void;
  /** The player's report of where a playing pause or copy is (or that it's left it). */
  setInsertPlayhead: (playhead: InsertPlayhead | null) => void;
  /** From the media element's own play / pause events (the player filters its own). */
  setPlaying: (p: boolean) => void;
  setVideoEl: (el: HTMLMediaElement | null) => void;
  /** Snapped to the nearest offered speed, applied to the media element, and persisted. */
  setPlaybackRate: (rate: number) => void;
  /**
   * The `<` / `>` shortcuts: one offered speed slower (-1) or faster (1). A press
   * at either end changes nothing but is still recorded as a (blocked) nudge.
   */
  stepPlaybackRate: (direction: -1 | 1) => void;
  /** Play/pause, restarting from the start if parked at the end. */
  togglePlayback: () => void;
  /** Play edited [from, to] once (or over and over), then stop where it started. */
  playWindowed: (window: PlayWindow) => void;
  /** Play a couple of seconds either side of edited second `at` (Play Around). */
  playAround: (at: number) => void;
}

/** Where a new or reopened project starts (spread by `loadVideo`, `openProject`, `reset`). */
export const PLAYBACK_RESET: Pick<PlaybackSlice, "currentTime" | "playing" | "insertPlayhead" | "playWindow"> = {
  currentTime: 0,
  playing: false,
  insertPlayhead: null,
  playWindow: null,
};

export const createPlaybackSlice: StateCreator<EditorState, [], [], PlaybackSlice> = (set, get) => {
  /**
   * Put the playhead where edited second `e` plays, the element on its frame.
   * Into a pause while playing, the element is left playing: the player
   * pauses it to hold the pause, as a pause of its own. One from here would
   * read as the viewer stopping playback.
   */
  const placeAtEdited = (e: number) => {
    const s = get();
    const seq = selectSequence(s);
    const spot = spotAtEdited(seq, e);
    if (!spot) return;
    const head = playheadAt(seq, spot);
    if (s.videoEl) s.videoEl.currentTime = frameSeekTime(selectShownTime(s, head));
    set({ currentTime: head.currentTime, insertPlayhead: head.insertPlayhead, retakePreview: null });
  };
  return {
    ...PLAYBACK_RESET,
    videoEl: null,
    playbackRate: DEFAULT_PLAYBACK_RATE,
    playbackRateNudge: { seq: 0, direction: 1, blocked: false },

    setCurrentTime: (currentTime) => set({ currentTime }),
    seekTo: (time) => {
      const s = get();
      const media = s.videoEl;
      // On the frame holding it (at the edit's end, its last: lib/sequencePlayback.ts `shownTime`).
      if (media) media.currentTime = frameSeekTime(selectShownTime(s, { currentTime: time, insertPlayhead: null }));
      // Jumping elsewhere ends an audition (it would otherwise stop mid-sentence) and a played stretch.
      set({ currentTime: time, retakePreview: null, insertPlayhead: null, playWindow: null });
    },
    seekToInsertion: (id, offset) => {
      const s = get();
      const placed = selectPlacedInsertions(s).find((p) => p.id === id);
      if (!placed) return;
      const at = Math.min(Math.max(0, offset), placed.duration);
      // A copy shows its own frame; a pause, at its point, the frame the export
      // holds there (the player holds it, pausing the element itself if it's playing).
      const time = placed.fill.kind === "range" ? placed.fill.start + at * placed.fill.rate : placed.point;
      const head = { currentTime: time, insertPlayhead: { id, offset: at } };
      set({ ...head, retakePreview: null, playWindow: null });
      if (s.videoEl) s.videoEl.currentTime = frameSeekTime(selectShownTime(s, head));
    },
    seekToEdited: (e) => {
      placeAtEdited(e);
      set({ playWindow: null });
    },
    setInsertPlayhead: (insertPlayhead) => set({ insertPlayhead }),
    setPlaying: (playing) => {
      if (get().playing === playing) return;
      set(playing ? { playing } : { playing, playWindow: null });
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
      if (s.playing) {
        // The player pauses the element (or stops a pause's clock) on this.
        set({ playing: false, playWindow: null });
        if (!media.paused) media.pause();
        return;
      }
      const seq = selectSequence(s);
      let spot = locate(seq, s, selectEditClock(s));
      // Parked at the end: from the start again.
      if (!spot || spotEdited(seq, spot) >= seq.length - 0.05) spot = spotAtEdited(seq, 0);
      if (!spot) return;
      // On the frame that plays (out of a cut it was parked in; in a pause,
      // the one it holds), then played here, inside the key press or click (a
      // browser may refuse a play() that isn't); a pause only runs its clock.
      const head = playheadAt(seq, spot);
      const shown = selectShownTime(s, head);
      if (Math.abs(media.currentTime - shown) > 1e-3) media.currentTime = frameSeekTime(shown);
      set({ ...head, playing: true });
      if (seq.pieces[spot.index].kind === "media") void media.play().catch(() => set({ playing: false }));
    },
    playWindowed: (window) => {
      const media = get().videoEl;
      if (!media || !(window.to > window.from)) return;
      placeAtEdited(window.from);
      set({ playWindow: window, playing: true });
      // Played here, inside the key press or click (as togglePlayback does); a pause only runs its clock.
      const seq = selectSequence(get());
      const spot = spotAtEdited(seq, window.from);
      if (spot && seq.pieces[spot.index].kind === "media" && media.paused) {
        void media.play().catch(() => set({ playing: false, playWindow: null }));
      }
    },
    playAround: (at) => {
      const s = get();
      const length = selectSequence(s).length;
      get().playWindowed(aroundWindow(at, length));
    },
  };
};
