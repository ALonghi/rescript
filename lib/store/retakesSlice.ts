/**
 * The retake review's slice of the editor store (see lib/retakes for the
 * detection). Suggestions are derived from `words` rather than stored, so
 * accepting one (a `deleteWords`) makes it disappear and undo/redo keep the
 * review in sync for free; only dismissals, focus and the running preview are
 * state.
 */
import type { StateCreator } from "zustand";
import { PLAYHEAD_EPSILON_S } from "../edits";
import {
  findRemovedRetakeWordIds,
  getRetakeSuggestions,
  type RetakeSuggestion,
} from "../retakes";
import type { TimeRange, Word } from "../types";
import { labelled } from "./history";
import { frameSeekTime } from "../sequencePlayback";

/**
 * A suggestion being auditioned. Playback runs from `start` to `end`, jumping
 * over `skip` ranges, then pauses and clears itself.
 */
export type RetakePreview = {
  id: string;
  /** "original" plays the stumble as recorded; "result" plays it as if cut. */
  mode: "original" | "result";
  start: number;
  end: number;
  skip: TimeRange[];
};

/** Lead-in / tail (s) around a previewed suggestion, for context. */
export const RETAKE_PREVIEW_PAD_S = 0.75;

export interface RetakesSlice {
  /** Suggestions the user dismissed this session. */
  dismissedRetakeIds: string[];
  /** Whether the review UI is open, and the suggestion it's focused on. */
  retakeReview: { open: boolean; activeId: string | null };
  /** The suggestion currently being auditioned, if any. */
  retakePreview: RetakePreview | null;

  /** Open the review, focused on `activeId` or the first suggestion. */
  openRetakeReview: (activeId?: string | null) => void;
  /** Close the review (stops a running preview). */
  closeRetakeReview: () => void;
  /**
   * Focus a suggestion (stopping an audition of another one); `seek` moves the
   * playhead to the start of its cut.
   */
  setActiveRetake: (id: string | null, options?: { seek?: boolean }) => void;
  /** Cut one suggestion's words (one undo step); focus moves to the next. */
  acceptRetake: (id: string) => void;
  /** Hide one suggestion for this session; focus moves to the next. */
  dismissRetake: (id: string) => void;
  /** Bring back every dismissed suggestion. */
  undismissRetakes: () => void;
  /** Cut every visible suggestion in a single undo step. */
  acceptAllRetakes: () => void;
  /** Restore the words of retakes that were cut (see findRemovedRetakes). */
  restoreRetakes: () => void;
  /** Play a suggestion with context, as recorded or as it would sound cut. */
  previewRetake: (id: string, mode?: RetakePreview["mode"]) => void;
  stopRetakePreview: () => void;
}

/** The rest of the editor store this slice reads and calls into. */
type RetakesHost = RetakesSlice & {
  words: Word[];
  duration: number;
  currentTime: number;
  videoEl: HTMLMediaElement | null;
  deleteWords: (ids: number[]) => void;
  restoreWords: (ids: number[]) => void;
  seekTo: (t: number) => void;
};

/** What loading another transcript does to the retake review. */
export const CLEARED_RETAKE_REVIEW = {
  dismissedRetakeIds: [] as string[],
  retakeReview: { open: false, activeId: null as string | null },
  retakePreview: null as RetakePreview | null,
};

let visibleMemo: {
  words: Word[];
  dismissed: string[];
  result: RetakeSuggestion[];
} | null = null;

/**
 * Retake suggestions for the current transcript, minus dismissed ones, in
 * transcript order. Referentially stable while `words` and the dismissals
 * don't change, so it is safe to use directly as a zustand selector.
 */
export function selectRetakeSuggestions(s: {
  words: Word[];
  dismissedRetakeIds: string[];
}): RetakeSuggestion[] {
  if (
    visibleMemo &&
    visibleMemo.words === s.words &&
    visibleMemo.dismissed === s.dismissedRetakeIds
  ) {
    return visibleMemo.result;
  }
  const all = getRetakeSuggestions(s.words);
  const dismissed = new Set(s.dismissedRetakeIds);
  const result = dismissed.size === 0 ? all : all.filter((r) => !dismissed.has(r.id));
  visibleMemo = { words: s.words, dismissed: s.dismissedRetakeIds, result };
  return result;
}

function findVisibleRetake(s: RetakesHost, id: string): RetakeSuggestion | null {
  return selectRetakeSuggestions(s).find((r) => r.id === id) ?? null;
}

/** The suggestion to focus once `id` is gone: the next one, else the previous. */
function neighborRetakeId(s: RetakesHost, id: string): string | null {
  const visible = selectRetakeSuggestions(s);
  const i = visible.findIndex((r) => r.id === id);
  if (i < 0) return null;
  return visible[i + 1]?.id ?? visible[i - 1]?.id ?? null;
}

/**
 * `preferred` if it's still visible after an edit; otherwise the first one at
 * or after `time` (re-detection can renumber neighbors), else the last one.
 */
function activeAfter(
  s: RetakesHost,
  preferred: string | null,
  time: number
): string | null {
  const visible = selectRetakeSuggestions(s);
  if (preferred && visible.some((r) => r.id === preferred)) return preferred;
  return (
    visible.find((r) => r.cutStart >= time - 1e-6)?.id ??
    visible[visible.length - 1]?.id ??
    null
  );
}

export const createRetakesSlice: StateCreator<RetakesHost, [], [], RetakesSlice> = (
  set,
  get
) => ({
  ...CLEARED_RETAKE_REVIEW,

  openRetakeReview: (activeId) => {
    const visible = selectRetakeSuggestions(get());
    const id =
      activeId && visible.some((r) => r.id === activeId)
        ? activeId
        : (visible[0]?.id ?? null);
    set({ retakeReview: { open: true, activeId: id } });
  },
  closeRetakeReview: () => {
    get().stopRetakePreview();
    set({ retakeReview: { open: false, activeId: null } });
  },
  setActiveRetake: (id, options) => {
    const s = get();
    const target = id ? findVisibleRetake(s, id) : null;
    if (id && !target) return;
    // An audition of another suggestion ends; the seek below alone would let
    // the media play on from the new spot.
    if (s.retakePreview && s.retakePreview.id !== id) s.stopRetakePreview();
    set({ retakeReview: { ...get().retakeReview, activeId: id } });
    if (target && options?.seek) {
      s.seekTo(target.cutStart + PLAYHEAD_EPSILON_S);
    }
  },
  acceptRetake: (id) => {
    const s = get();
    const target = findVisibleRetake(s, id);
    if (!target) return;
    const nextActive = neighborRetakeId(s, id);
    if (s.retakePreview?.id === id) s.stopRetakePreview();
    labelled("history.removeRetake", () => get().deleteWords(target.cutWordIds));
    set((st) => ({
      retakeReview: { ...st.retakeReview, activeId: activeAfter(st, nextActive, target.cutStart) },
    }));
  },
  dismissRetake: (id) => {
    const s = get();
    const target = findVisibleRetake(s, id);
    if (!target) return;
    const nextActive = neighborRetakeId(s, id);
    if (s.retakePreview?.id === id) s.stopRetakePreview();
    set((st) => ({ dismissedRetakeIds: [...st.dismissedRetakeIds, id] }));
    set((st) => ({
      retakeReview: { ...st.retakeReview, activeId: activeAfter(st, nextActive, target.cutStart) },
    }));
  },
  undismissRetakes: () => {
    if (get().dismissedRetakeIds.length === 0) return;
    set({ dismissedRetakeIds: [] });
  },
  acceptAllRetakes: () => {
    const s = get();
    const visible = selectRetakeSuggestions(s);
    if (visible.length === 0) return;
    s.stopRetakePreview();
    labelled("history.removeRetakes", () => s.deleteWords(visible.flatMap((r) => r.cutWordIds)));
    set((st) => ({ retakeReview: { ...st.retakeReview, activeId: null } }));
  },
  restoreRetakes: () => {
    const ids = findRemovedRetakeWordIds(get().words);
    if (ids.length === 0) return;
    labelled("history.restoreRetake", () => get().restoreWords(ids));
  },
  previewRetake: (id, mode = "original") => {
    const s = get();
    const target = findVisibleRetake(s, id);
    const media = s.videoEl;
    if (!target || !media) return;
    const total = Number.isFinite(media.duration) ? media.duration : s.duration;
    const start = Math.max(0, target.cutStart - RETAKE_PREVIEW_PAD_S);
    const end = Math.min(total || Infinity, target.keepEnd + RETAKE_PREVIEW_PAD_S);
    const skip =
      mode === "result" && target.keepStart > target.cutStart
        ? [{ start: target.cutStart, end: target.keepStart }]
        : [];
    media.currentTime = frameSeekTime(start);
    set({
      currentTime: start,
      retakePreview: { id, mode, start, end, skip },
      retakeReview: { ...s.retakeReview, activeId: id },
    });
    void media.play();
  },
  stopRetakePreview: () => {
    const { retakePreview, videoEl } = get();
    if (!retakePreview) return;
    set({ retakePreview: null });
    if (videoEl && !videoEl.paused) videoEl.pause();
  },
});
