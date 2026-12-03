"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { trimEdgeBounds } from "@/lib/edits";
import { MIN_PAUSE_S, pauseGapNear } from "@/lib/insertions";
import { useEditorStore } from "@/lib/store";
import type { ClipSegment, Word } from "@/lib/types";
import { laneAt, PAUSE_GRIP_PX, type TrackScale } from "./geometry";
import { timelineTargetAt, type TargetScene, type TimelineTarget } from "./targets";

/** Pixels-per-second above which edge handles appear on words. */
export const HANDLE_VIS_PPS = 40;
/** Where word handles show, a gap must be this wide (px) for a pause grip to take it over. */
const GRIP_MIN_GAP_PX = 12;
/** A press that moves less than this (px) is a click. */
const CLICK_SLOP_PX = 3;
/** Holding a touch this long (ms) without moving opens the context menu. */
const LONG_PRESS_MS = 480;
const LONG_PRESS_SLOP_PX = 8;

type Drag =
  | { type: "seek" }
  | { type: "word"; wordId: number; edge: "start" | "end"; origStart: number; origEnd: number }
  /**
   * `time` tracks where the dragged edge currently sits (mutated as the drag
   * moves); `lo`/`hi` bound it to this clip and the gap next to it, so an edge
   * can close a gap completely but never cross the neighbouring clip's handle.
   */
  | { type: "trim"; edge: "in" | "out"; time: number; lo: number; hi: number }
  /** Pulling a pause open at `point` from track x `x0`; `id` once it's open. */
  | { type: "pause-open"; point: number; x0: number; id: number | null; moved: boolean }
  /** Resizing pause `id`, whose block starts at track x `x0`. */
  | { type: "pause-resize"; id: number; x0: number };

export interface TimelineHover {
  clip: number | null;
  cut: number | null;
  split: number | null;
  pause: number | null;
  /** A gap between words a pause can be pulled open in (original seconds). */
  gap: number | null;
}

const NO_HOVER: TimelineHover = { clip: null, cut: null, split: null, pause: null, gap: null };

/** What a press on the track's background selects (Finder-style: the thing under it). */
export function selectTarget(target: TimelineTarget): void {
  const store = useEditorStore.getState();
  switch (target.kind) {
    case "pause":
    case "copy":
      store.selectInsertion(target.id);
      return;
    case "cut":
      store.setSelectedCutIndex(target.index);
      store.setSelectedWords([]);
      return;
    case "word":
      store.setSelectedWords([target.wordId]);
      return;
    case "clip":
    case "split":
    case "empty":
      store.setSelectedClipIndex(target.kind === "clip" ? target.index : null);
      store.setSelectedCutIndex(null);
      store.setSelectedWords([]);
      store.selectInsertion(null);
  }
}

/** Move the playhead to track x: into the pause there, or onto the media. */
export function seekToX(scale: TrackScale, x: number): void {
  const at = scale.at(x);
  const store = useEditorStore.getState();
  if (at.span) store.seekToPause(at.span.insertion.id, at.span.insertion.point, at.offset);
  else store.seekTo(at.t);
}

/**
 * The timeline's pointer handling: hover, and the drags a press starts.
 * - The background seeks and selects what's under the pointer, and scrubs
 *   while dragged; a touch held still opens the context menu (`onLongPress`).
 * - Word edges retime a word; clip edges trim, bounded to the clip and the
 *   gap beside it.
 * - A gap between words pulls a pause open as it's dragged right (a press
 *   that doesn't move is a click there); a pause's end resizes it.
 * Each drag is one undo step. `scene` is what hit-testing reads; `scale`
 * maps the pointer to times.
 */
export function useTimelinePointer({
  scrollRef,
  scene,
  onLongPress,
  holdScale,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  scene: TargetScene;
  onLongPress: (clientX: number, clientY: number) => void;
  /**
   * A drag that changes a pause's length changes the track's: the timeline's
   * fit is held at this length through it (null lets it go), so the edge
   * stays under the pointer.
   */
  holdScale: (trackLength: number | null) => void;
}) {
  const { scale } = scene;
  const dragRef = useRef<Drag | null>(null);
  const pressRef = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  const [dragging, setDragging] = useState<Drag["type"] | null>(null);
  const [hover, setHover] = useState<TimelineHover>(NO_HOVER);

  /** Track x (px) and lane under a client point. */
  const pointAt = useCallback(
    (clientX: number, clientY: number) => {
      const el = scrollRef.current;
      if (!el) return { x: 0, y: 0 };
      const rect = el.getBoundingClientRect();
      return { x: clientX - rect.left + el.scrollLeft, y: clientY - rect.top };
    },
    [scrollRef]
  );

  const cancelLongPress = useCallback(() => {
    const press = pressRef.current;
    if (press?.timer) clearTimeout(press.timer);
    pressRef.current = null;
  }, []);

  const endDrag = useCallback(() => {
    cancelLongPress();
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(null);
    if (drag.type === "pause-open" || drag.type === "pause-resize") holdScale(null);
    const store = useEditorStore.getState();
    if (drag.type === "pause-open" && !drag.moved) {
      // A click on the gap: seek there, like anywhere else on the track.
      store.seekTo(drag.point);
      return;
    }
    if (drag.type !== "seek") store.endGesture();
  }, [cancelLongPress, holdScale]);

  useEffect(() => {
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    return () => {
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
    };
  }, [endDrag]);

  const hoverAt = useCallback(
    (x: number, y: number): TimelineHover => {
      const lane = laneAt(y);
      const target = timelineTargetAt(x, lane === "ruler" ? "track" : lane, scene);
      const t = scale.at(x).t;
      const next: TimelineHover = {
        ...NO_HOVER,
        clip: scene.clips.find((c) => t >= c.start && t < c.end && !scale.at(x).span)?.index ?? null,
        cut: target.kind === "cut" ? target.index : null,
        split: target.kind === "split" ? target.id : null,
        pause: target.kind === "pause" ? target.id : null,
      };
      if (lane === "words" && target.kind !== "pause") {
        const pps = scale.pps;
        const gap = pauseGapNear(t, scene.words, scene.splits.map((b) => b.time), scene.cuts, PAUSE_GRIP_PX / pps);
        if (gap !== null && !scale.clock.spans.some((s) => Math.abs(s.insertion.point - gap) < 1e-6)) {
          // Zoomed in, word edges have their own handles: leave narrow gaps to them.
          const after = scene.words.findIndex((w) => w.start >= gap - 1e-6);
          const prev = after > 0 ? scene.words[after - 1] : null;
          const gapPx = prev && after >= 0 ? (scene.words[after].start - prev.end) * pps : Infinity;
          if (pps < HANDLE_VIS_PPS || gapPx >= GRIP_MIN_GAP_PX) next.gap = gap;
        }
      }
      return next;
    },
    [scene, scale]
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent) => {
      const { x, y } = pointAt(e.clientX, e.clientY);
      const press = pressRef.current;
      if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > LONG_PRESS_SLOP_PX) cancelLongPress();
      const drag = dragRef.current;
      if (!drag) {
        const next = hoverAt(x, y);
        setHover((prev) =>
          prev.clip === next.clip &&
          prev.cut === next.cut &&
          prev.split === next.split &&
          prev.pause === next.pause &&
          prev.gap === next.gap
            ? prev
            : next
        );
        return;
      }
      const store = useEditorStore.getState();
      const t = scale.at(x).t;
      switch (drag.type) {
        case "seek":
          seekToX(scale, x);
          return;
        case "word":
          if (drag.edge === "start") store.adjustWordBounds(drag.wordId, t, drag.origEnd);
          else store.adjustWordBounds(drag.wordId, drag.origStart, t);
          return;
        case "trim": {
          const next = Math.min(Math.max(t, drag.lo), drag.hi);
          if (Math.abs(next - drag.time) < 1e-4) return;
          store.trimEdge(drag.edge, drag.time, next);
          drag.time = next;
          return;
        }
        case "pause-open": {
          if (!drag.moved && Math.abs(x - drag.x0) < CLICK_SLOP_PX) return;
          if (!drag.moved) {
            drag.moved = true;
            store.beginGesture();
          }
          const seconds = (x - drag.x0) / scale.pps;
          if (seconds < MIN_PAUSE_S) {
            // Pushed back shut: nothing opened (the gesture then undoes to nothing).
            if (drag.id !== null) store.removeInsertion(drag.id);
            drag.id = null;
          } else if (drag.id === null) {
            drag.id = store.addPause(drag.point, seconds);
          } else {
            store.setPauseDuration(drag.id, seconds);
          }
          return;
        }
        case "pause-resize":
          store.setPauseDuration(drag.id, Math.max(MIN_PAUSE_S, (x - drag.x0) / scale.pps));
          return;
      }
    },
    [pointAt, hoverAt, scale, cancelLongPress]
  );

  const onPointerLeave = useCallback(() => {
    if (!dragRef.current) setHover(NO_HOVER);
  }, []);

  const begin = useCallback((e: ReactPointerEvent, drag: Drag) => {
    dragRef.current = drag;
    setDragging(drag.type);
    setHover(NO_HOVER);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }, []);

  const onBackgroundPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      if (e.button !== 0) return;
      // Handles, chips and marks start their own drags.
      if ((e.target as HTMLElement).closest("[data-tl-interactive]")) return;
      const { x, y } = pointAt(e.clientX, e.clientY);
      const lane = laneAt(y);
      selectTarget(timelineTargetAt(x, lane === "words" ? "track" : lane, scene));
      begin(e, { type: "seek" });
      seekToX(scale, x);
      if (e.pointerType === "touch") {
        const { clientX, clientY } = e;
        const timer = setTimeout(() => {
          pressRef.current = null;
          dragRef.current = null;
          setDragging(null);
          onLongPress(clientX, clientY);
        }, LONG_PRESS_MS);
        pressRef.current = { x: clientX, y: clientY, timer };
      }
    },
    [pointAt, scene, scale, begin, onLongPress]
  );

  const startWordDrag = useCallback(
    (e: ReactPointerEvent, word: Word, edge: "start" | "end") => {
      e.stopPropagation();
      e.preventDefault();
      useEditorStore.getState().beginGesture();
      begin(e, { type: "word", wordId: word.id, edge, origStart: word.start, origEnd: word.end });
    },
    [begin]
  );

  const startTrimDrag = useCallback(
    (e: ReactPointerEvent, clip: ClipSegment, edge: "in" | "out") => {
      e.stopPropagation();
      e.preventDefault();
      const store = useEditorStore.getState();
      store.setSelectedClipIndex(clip.index);
      store.beginGesture();
      // Reclaiming may consume the whole gap next to this clip, but no further:
      // past that lies the neighbour's own handle, and dragging through it used
      // to trim the wrong clip.
      const { lo, hi } = trimEdgeBounds(clip, edge, scene.cuts as { start: number; end: number }[]);
      begin(e, { type: "trim", edge, time: edge === "in" ? clip.start : clip.end, lo, hi });
    },
    [begin, scene.cuts]
  );

  const startPauseOpen = useCallback(
    (e: ReactPointerEvent, point: number) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      holdScale(scale.clock.length);
      begin(e, { type: "pause-open", point, x0: scale.x(point, "before"), id: null, moved: false });
    },
    [begin, scale, holdScale]
  );

  const startPauseResize = useCallback(
    (e: ReactPointerEvent, id: number) => {
      if (e.button !== 0) return;
      const span = scale.clock.span(id);
      if (!span) return;
      e.stopPropagation();
      e.preventDefault();
      const store = useEditorStore.getState();
      store.selectInsertion(id);
      store.beginGesture();
      holdScale(scale.clock.length);
      begin(e, { type: "pause-resize", id, x0: span.start * scale.pps });
    },
    [begin, scale, holdScale]
  );

  return {
    /** The drag under way, or null. */
    dragging,
    hover,
    pointAt,
    onBackgroundPointerDown,
    onPointerMove,
    onPointerLeave,
    startWordDrag,
    startTrimDrag,
    startPauseOpen,
    startPauseResize,
  };
}
