"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { trimEdgeBounds } from "@/lib/edits";
import { selectPlayheadTrack } from "@/lib/editPlan";
import { MIN_PAUSE_S, pauseGapNear, wordIndexAt } from "@/lib/insertions";
import { markerAnchorAt } from "@/lib/markers";
import { dropPoint, extendRange, movesTo, snapToEdges, wordsBetween } from "@/lib/rangeSelection";
import { useEditorStore } from "@/lib/store";
import { insertionRange, rangeBetween, rangeTrack, type TrackRange } from "@/lib/trackRange";
import type { ClipSegment, Word } from "@/lib/types";
import { laneAt, PAUSE_GRIP_PX } from "./geometry";
import { timelineTargetAt, type TargetScene } from "./targets";
import { seekToX, selectedSpan, selectTarget } from "./targetSelection";

/** Pixels-per-second above which edge handles appear on words. */
export const HANDLE_VIS_PPS = 40;
/** Where word handles show, a gap must be this wide (px) for a pause grip to take it over. */
const GRIP_MIN_GAP_PX = 12;
/** How near a gap (px) a tap on the word lane picks it on a touch screen, which has no hover to show the grip. */
const TAP_GAP_PX = 16;
/** A press that moves less than this (px) is a click. */
const CLICK_SLOP_PX = 3;
/**
 * Holding a touch this long (ms) without moving opens the context menu.
 * Until it moves past the slop (px), the touch is only a press: no drag
 * starts, so the menu never opens over one half done.
 */
const LONG_PRESS_MS = 480;
const LONG_PRESS_SLOP_PX = 8;
/** A range's end dragged within this many px of a word's or a pause's edge snaps to it. */
const SNAP_PX = 6;
/** Within this many px of the view's edge, a drag scrolls the timeline along. */
const EDGE_SCROLL_PX = 28;
const EDGE_SCROLL_STEP_PX = 14;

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
  | { type: "pause-resize"; id: number; x0: number }
  /**
   * A press on the word lane or the track: a click (on release, `click`
   * selects what was pressed), or a drag that selects a range from track
   * second `u0` — on the word lane, the words from `wordId` to the one under
   * the pointer.
   */
  | { type: "select"; x0: number; u0: number; wordId: number | null; moved: boolean; click: () => void }
  /** One end of the selected range dragged; the other stays at track second `fixed`. */
  | { type: "range-edge"; fixed: number }
  /** The selection dragged to move it, grabbed `grab` seconds into it; `target` is where it would land. */
  | { type: "move"; range: TrackRange; start: number; end: number; grab: number; x0: number; moved: boolean; target: number | null }
  /** A marker dragged along the ruler. */
  | { type: "marker"; id: number; x0: number; moved: boolean }
  /** A copy's start or end re-trimmed in the recording, from its source `start0`–`end0` at `rate`. */
  | { type: "copy-trim"; id: number; edge: "start" | "end"; x0: number; start0: number; end0: number; rate: number };

export interface TimelineHover {
  clip: number | null;
  cut: number | null;
  split: number | null;
  /** A split inside a pause or a copy, by its second half. */
  insertionSplit: number | null;
  pause: number | null;
  /** A gap between words a pause can be pulled open in (original seconds). */
  gap: number | null;
  /** Over the selection on the track, which a drag moves. */
  movable: boolean;
}

/** A section being dragged: where it would sit (track px) and where it would land, if anywhere. */
export interface MoveGhost {
  left: number;
  width: number;
  /** Track px of the drop point; null over the section itself (nothing would move). */
  target: number | null;
}

const NO_HOVER: TimelineHover = { clip: null, cut: null, split: null, insertionSplit: null, pause: null, gap: null, movable: false };

/** macOS takes Control-click as the secondary click. */
const CONTROL_CLICK_IS_SECONDARY = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);

/**
 * Whether a press is a context click, which the context menu answers: the
 * secondary button, or on macOS (`controlIsSecondary`) Control with the
 * primary one, which the browser reports as a primary press before it opens
 * the menu. Taken as a press too, it would seek and select what's under it,
 * and the range the menu is for would shrink to a word.
 */
export function contextClick(e: { button: number; ctrlKey: boolean }, controlIsSecondary: boolean): boolean {
  return e.button === 2 || (controlIsSecondary && e.button === 0 && e.ctrlKey);
}

/**
 * The timeline's pointer handling: hover, and the drags a press starts.
 * - The ruler scrubs. A touch held still on the ruler, the track, a word, a
 *   marker or a pause opens the context menu (`onLongPress`): iOS has no
 *   `contextmenu` for touch.
 * - On the word lane and the track, a click seeks and selects what's under
 *   the pointer; a drag selects a range (on the word lane, whole words) with
 *   the playhead following; a drag that starts on the selection moves it
 *   (dropped between words, or either side of a pause or copy; Esc calls it
 *   off); Shift-click stretches the selection to the point.
 * - The selected range's ends, word edges, clip edges (trim, bounded to the
 *   clip and the gap beside it), copy edges and markers drag.
 * - A gap between words pulls a pause open as it's dragged right (a press
 *   that doesn't move is a click there); a pause's end resizes it, a press
 *   on it selects it with the playhead there. On a touch screen, a tap near
 *   a gap picks it so its grip shows.
 * - A double-click on a marker names it.
 * Each edit is one undo step. One pointer at a time: while one is down, a
 *   second finger (or another kind of pointer, while one drags) is left out.
 *   A press the system calls off (`pointercancel`) does no more: a move
 *   isn't dropped, a click isn't taken; an edit made live as it dragged
 *   stays as it shows. `scene` is what hit-testing reads; `scale` maps the
 *   pointer to times.
 */
export function useTimelinePointer({
  scrollRef,
  scene,
  onLongPress,
  holdScale,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  scene: TargetScene;
  /** A touch held still at a client point (on marker `markerId`, if one was pressed). */
  onLongPress: (clientX: number, clientY: number, markerId: number | null) => void;
  /**
   * A drag that changes a pause's (or a copy's) length changes the track's:
   * the timeline's fit is held at this length through it (null lets it go),
   * so the edge stays under the pointer.
   */
  holdScale: (trackLength: number | null) => void;
}) {
  const { scale } = scene;
  const dragRef = useRef<Drag | null>(null);
  /** The kind of pointer (mouse, pen, touch) the drag under way is by. */
  const dragPointerRef = useRef<string | null>(null);
  const pressRef = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  const [dragging, setDragging] = useState<Drag["type"] | null>(null);
  const [hover, setHover] = useState<TimelineHover>(NO_HOVER);
  const [ghost, setGhost] = useState<MoveGhost | null>(null);
  /** A gap picked by a tap (touch screens): its grip shows until something else is pressed. */
  const [tappedGap, setTappedGap] = useState<number | null>(null);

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

  /**
   * A touch held still opens the context menu instead (for marker
   * `markerId` when one was pressed). It takes the press over: the drag it
   * began is let go of, with nothing of it left showing. None has moved yet
   * (`onPointerMove` holds a drag back until the touch leaves the slop, and
   * that calls the long-press off), so there's nothing to undo or commit.
   */
  const armLongPress = useCallback(
    (e: ReactPointerEvent, markerId: number | null = null) => {
      if (e.pointerType !== "touch") return;
      const { clientX, clientY } = e;
      const timer = setTimeout(() => {
        pressRef.current = null;
        dragRef.current = null;
        setDragging(null);
        setGhost(null);
        onLongPress(clientX, clientY, markerId);
      }, LONG_PRESS_MS);
      pressRef.current = { x: clientX, y: clientY, timer };
    },
    [onLongPress]
  );

  /**
   * The press is over: let go of (`commit`) or call off the drag. Called off
   * (Esc, `pointercancel`), a click does nothing and a move isn't dropped; an
   * edit made live as it dragged keeps what it shows, as one undo step.
   */
  const finish = useCallback(
    (commit: boolean) => {
      cancelLongPress();
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      setDragging(null);
      setGhost(null);
      if (drag.type === "pause-open" || drag.type === "pause-resize" || drag.type === "copy-trim") holdScale(null);
      const store = useEditorStore.getState();
      switch (drag.type) {
        case "pause-open":
          // A click on the gap: seek there, like anywhere else on the track.
          if (drag.moved) store.endGesture();
          else if (commit) store.seekTo(drag.point);
          return;
        case "select":
          if (!drag.moved && commit) drag.click();
          return;
        case "move":
          if (!commit) return;
          if (!drag.moved) seekToX(scale, drag.x0);
          else if (drag.target !== null) store.moveTimeRange(drag.target, drag.range);
          return;
        case "marker":
          if (drag.moved) store.endGesture();
          else if (commit) seekToX(scale, drag.x0);
          return;
        case "seek":
        case "range-edge":
          return;
        default:
          store.endGesture();
      }
    },
    [cancelLongPress, holdScale, scale]
  );

  /**
   * Whether a pointer event is the press's to act on: a primary pointer's
   * (never a second finger's), and while a drag is under way, of the kind of
   * pointer making it.
   */
  const ours = useCallback(
    (e: PointerEvent | ReactPointerEvent) => e.isPrimary && (!dragRef.current || e.pointerType === dragPointerRef.current),
    []
  );

  /**
   * Whether a press starts anything: only the primary button of a pointer
   * that's `ours`, and not a context click (`contextClick`). A drag its
   * pointer left open (the release never came) ends before another starts.
   */
  const takePress = useCallback(
    (e: ReactPointerEvent): boolean => {
      if (e.button !== 0 || contextClick(e, CONTROL_CLICK_IS_SECONDARY) || !ours(e)) return false;
      if (dragRef.current) finish(false);
      return true;
    },
    [ours, finish]
  );

  useEffect(() => {
    const up = (e: PointerEvent) => {
      if (ours(e)) finish(e.type === "pointerup");
    };
    // Esc lets go of a move without moving anything (before the editor's Esc clears the selection).
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || dragRef.current?.type !== "move") return;
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("keydown", key, true);
    };
  }, [finish, ours]);

  /** The gap a grip can open at track x; `tapped` (a finger's tap) takes narrow ones too, which hover leaves to word edges. */
  const gapNear = useCallback(
    (x: number, reachPx: number, tapped = false): number | null => {
      const t = scale.at(x).t;
      const pps = scale.pps;
      const gap = pauseGapNear(t, scene.words, scene.splits.map((b) => b.time), scene.cuts, reachPx / pps);
      if (gap === null || scale.clock.spans.some((s) => Math.abs(s.insertion.point - gap) < 1e-6)) return null;
      // Zoomed in, word edges have their own handles: leave narrow gaps to them.
      const after = scene.words.findIndex((w) => w.start >= gap - 1e-6);
      const prev = after > 0 ? scene.words[after - 1] : null;
      const gapPx = prev && after >= 0 ? (scene.words[after].start - prev.end) * pps : Infinity;
      return tapped || pps < HANDLE_VIS_PPS || gapPx >= GRIP_MIN_GAP_PX ? gap : null;
    },
    [scene, scale]
  );

  const hoverAt = useCallback(
    (x: number, y: number): TimelineHover => {
      const lane = laneAt(y);
      const target = timelineTargetAt(x, lane === "ruler" ? "track" : lane, scene);
      const at = scale.at(x);
      const t = at.t;
      const u = x / scale.pps;
      const selected = lane === "track" ? selectedSpan(scale, scene.clips) : null;
      // The pause under the pointer, by a split inside it too (its handle shows at that half's end).
      const pause = at.span?.insertion.fill.kind === "pause" ? at.span.insertion.id : null;
      return {
        clip: scene.clips.find((c) => t >= c.start && t < c.end && !at.span)?.index ?? null,
        cut: target.kind === "cut" ? target.index : null,
        split: target.kind === "split" ? target.id : null,
        insertionSplit: target.kind === "insertion-split" ? target.second : null,
        pause,
        gap: lane === "words" && pause === null ? gapNear(x, PAUSE_GRIP_PX) : null,
        movable: !!selected && u >= selected.start && u <= selected.end,
      };
    },
    [scene, scale, gapNear]
  );

  /** Scroll the view along when a drag nears its edge. */
  const edgeScroll = useCallback(
    (clientX: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (clientX < rect.left + EDGE_SCROLL_PX) el.scrollLeft -= EDGE_SCROLL_STEP_PX;
      else if (clientX > rect.right - EDGE_SCROLL_PX) el.scrollLeft += EDGE_SCROLL_STEP_PX;
    },
    [scrollRef]
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent) => {
      if (!ours(e)) return;
      const { x, y } = pointAt(e.clientX, e.clientY);
      const press = pressRef.current;
      if (press) {
        // Still a press the long-press may take: no drag moves yet. Past the slop it's a drag, and no long-press.
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= LONG_PRESS_SLOP_PX) return;
        cancelLongPress();
      }
      const drag = dragRef.current;
      if (!drag) {
        const next = hoverAt(x, y);
        setHover((prev) =>
          prev.clip === next.clip &&
          prev.cut === next.cut &&
          prev.split === next.split &&
          prev.insertionSplit === next.insertionSplit &&
          prev.pause === next.pause &&
          prev.gap === next.gap &&
          prev.movable === next.movable
            ? prev
            : next
        );
        return;
      }
      const store = useEditorStore.getState();
      const clock = scale.clock;
      const t = scale.at(x).t;
      const u = Math.min(Math.max(0, x / scale.pps), clock.length);
      /** `u` snapped to a nearby edge (a range's end). */
      const snapped = () => snapToEdges(clock, scene.words, u, SNAP_PX / scale.pps);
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
            setTappedGap(null);
          } else {
            store.setPauseDuration(drag.id, seconds);
          }
          return;
        }
        case "pause-resize":
          store.setPauseDuration(drag.id, Math.max(MIN_PAUSE_S, (x - drag.x0) / scale.pps));
          return;
        case "select": {
          if (!drag.moved && Math.abs(x - drag.x0) < CLICK_SLOP_PX) return;
          drag.moved = true;
          edgeScroll(e.clientX);
          if (drag.wordId !== null) {
            const word = scene.words[Math.min(scene.words.length - 1, wordIndexAt(scene.words, t))];
            if (word) store.setSelectedWords(wordsBetween(scene.words, drag.wordId, word.id));
            seekToX(scale, x);
          } else {
            const end = snapped();
            store.setTimeRange(rangeBetween(clock, drag.u0, end));
            seekToX(scale, end * scale.pps);
          }
          return;
        }
        case "range-edge": {
          edgeScroll(e.clientX);
          const end = snapped();
          if (Math.abs(end - drag.fixed) > 1e-3) store.setTimeRange(rangeBetween(clock, drag.fixed, end));
          seekToX(scale, end * scale.pps);
          return;
        }
        case "move": {
          if (!drag.moved && Math.abs(x - drag.x0) < CLICK_SLOP_PX) return;
          drag.moved = true;
          edgeScroll(e.clientX);
          const left = u - drag.grab;
          const at = dropPoint(clock, scene.words, scene.cuts, left);
          drag.target = movesTo(drag, at) ? at : null;
          setGhost({
            left: left * scale.pps,
            width: (drag.end - drag.start) * scale.pps,
            target: drag.target === null ? null : drag.target * scale.pps,
          });
          return;
        }
        case "marker":
          if (!drag.moved && Math.abs(x - drag.x0) < CLICK_SLOP_PX) return;
          if (!drag.moved) {
            drag.moved = true;
            store.beginGesture();
          }
          store.moveMarker(drag.id, markerAnchorAt(clock, u));
          return;
        case "copy-trim": {
          const shift = ((x - drag.x0) / scale.pps) * drag.rate;
          if (drag.edge === "start") store.setCopySource(drag.id, drag.start0 + shift, drag.end0);
          else store.setCopySource(drag.id, drag.start0, drag.end0 + shift);
          return;
        }
      }
    },
    [ours, pointAt, hoverAt, scale, scene, cancelLongPress, edgeScroll]
  );

  const onPointerLeave = useCallback(() => {
    if (!dragRef.current) setHover(NO_HOVER);
  }, []);

  /**
   * Start `drag`. The scroller captures the pointer, not the handle pressed:
   * a handle can unmount mid-drag (the pause grip hides once a drag starts,
   * chips and marks scrolled out of view are culled), and its capture would
   * go with it — moves outside the timeline, and the release, would be lost.
   * (So clicks and double-clicks land on the scroller: `onDoubleClick`.)
   */
  const begin = useCallback(
    (e: ReactPointerEvent, drag: Drag) => {
      dragRef.current = drag;
      dragPointerRef.current = e.pointerType;
      setDragging(drag.type);
      setHover(NO_HOVER);
      (scrollRef.current ?? (e.currentTarget as HTMLElement)).setPointerCapture(e.pointerId);
    },
    [scrollRef]
  );

  /**
   * A double-click names the marker under it. The scroller has the pointer
   * through each press (`begin`), so the double-click comes to it, not to
   * the marker: what's under the pointer says which marker it was.
   */
  const onDoubleClick = useCallback((e: ReactMouseEvent) => {
    const marker = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-marker]");
    if (marker) useEditorStore.getState().editMarkerName(Number(marker.dataset.marker));
  }, []);

  const onBackgroundPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      // Handles, chips and marks start their own drags.
      if ((e.target as HTMLElement).closest("[data-tl-interactive]") || !takePress(e)) return;
      const { x, y } = pointAt(e.clientX, e.clientY);
      const lane = laneAt(y);
      const u = x / scale.pps;
      const store = useEditorStore.getState();
      setTappedGap(null);
      if (lane === "ruler") {
        begin(e, { type: "seek" });
        seekToX(scale, x);
        armLongPress(e);
        return;
      }
      const selected = selectedSpan(scale, scene.clips);
      const snappedU = snapToEdges(scale.clock, scene.words, u, SNAP_PX / scale.pps);
      if (e.shiftKey) {
        const range = extendRange(scale.clock, selected, selectPlayheadTrack(store), snappedU);
        if (range) store.setTimeRange(range);
        return;
      }
      if (lane === "track" && selected && u >= selected.start && u <= selected.end) {
        begin(e, { type: "move", range: selected.range, start: selected.start, end: selected.end, grab: u - selected.start, x0: x, moved: false, target: null });
        armLongPress(e);
        return;
      }
      // What's under it, a split there or not: the piece either side of one is pressed right up to it.
      const target = timelineTargetAt(x, lane === "words" ? "track" : lane, scene, { splits: false });
      const gap = lane === "words" && e.pointerType !== "mouse" ? gapNear(x, TAP_GAP_PX, true) : null;
      begin(e, {
        type: "select",
        x0: x,
        u0: snappedU,
        wordId: null,
        moved: false,
        click: () => {
          selectTarget(target);
          if (gap !== null) setTappedGap(gap);
        },
      });
      seekToX(scale, x);
      armLongPress(e);
    },
    [takePress, pointAt, scene, scale, begin, armLongPress, gapNear]
  );

  /**
   * A press on a word chip: the playhead goes to the word; a click selects
   * it as the transcript does (its range), a drag selects the words it crosses.
   */
  const startChipPress = useCallback(
    (e: ReactPointerEvent, word: Word) => {
      if (!takePress(e)) return;
      e.stopPropagation();
      setTappedGap(null);
      const store = useEditorStore.getState();
      if (e.shiftKey) {
        const ids = store.selectedWordIds.length > 0 ? store.selectedWordIds : [word.id];
        const first = scene.words.find((w) => ids.includes(w.id));
        if (first) store.setSelectedWords(wordsBetween(scene.words, first.id, word.id));
        return;
      }
      const { x } = pointAt(e.clientX, e.clientY);
      // A finger has no hover to show a gap's grip: a tap at a word's edge picks the gap there too.
      const gap = e.pointerType !== "mouse" ? gapNear(x, TAP_GAP_PX, true) : null;
      store.seekTo(word.start);
      begin(e, {
        type: "select",
        x0: x,
        u0: x / scale.pps,
        wordId: word.id,
        moved: false,
        click: () => {
          selectTarget({ kind: "word", wordId: word.id, time: word.start });
          if (gap !== null) setTappedGap(gap);
        },
      });
      armLongPress(e);
    },
    [takePress, pointAt, scene.words, scale, begin, armLongPress, gapNear]
  );

  const startRangeEdge = useCallback(
    (e: ReactPointerEvent, edge: "start" | "end") => {
      const range = useEditorStore.getState().timeRange;
      const span = range ? rangeTrack(scale.clock, range) : null;
      if (!span || !takePress(e)) return;
      e.stopPropagation();
      e.preventDefault();
      begin(e, { type: "range-edge", fixed: edge === "start" ? span.end : span.start });
    },
    [takePress, begin, scale]
  );

  /** A press on a marker selects it; a drag moves it, a click puts the playhead there, a long touch opens its menu. */
  const startMarkerDrag = useCallback(
    (e: ReactPointerEvent, id: number) => {
      if (!takePress(e)) return;
      e.stopPropagation();
      const { x } = pointAt(e.clientX, e.clientY);
      useEditorStore.getState().selectMarker(id);
      begin(e, { type: "marker", id, x0: x, moved: false });
      armLongPress(e, id);
    },
    [takePress, pointAt, begin, armLongPress]
  );

  /** A press on a pause selects it and puts the playhead in it, where pressed; a long touch opens its menu. */
  const startPausePress = useCallback(
    (e: ReactPointerEvent, id: number) => {
      if (!takePress(e)) return;
      e.stopPropagation();
      setTappedGap(null);
      useEditorStore.getState().selectInsertion(id);
      seekToX(scale, pointAt(e.clientX, e.clientY).x);
      armLongPress(e);
    },
    [takePress, scale, pointAt, armLongPress]
  );

  const startCopyTrim = useCallback(
    (e: ReactPointerEvent, id: number, edge: "start" | "end") => {
      if (!takePress(e)) return;
      const copy = useEditorStore.getState().insertions.find((i) => i.id === id);
      if (!copy || copy.fill.kind !== "range") return;
      e.stopPropagation();
      e.preventDefault();
      const store = useEditorStore.getState();
      store.setTimeRange(insertionRange(copy));
      store.beginGesture();
      holdScale(scale.clock.length);
      const { x } = pointAt(e.clientX, e.clientY);
      begin(e, { type: "copy-trim", id, edge, x0: x, start0: copy.fill.start, end0: copy.fill.end, rate: copy.fill.rate });
    },
    [takePress, begin, scale, holdScale, pointAt]
  );

  const startWordDrag = useCallback(
    (e: ReactPointerEvent, word: Word, edge: "start" | "end") => {
      if (!takePress(e)) return;
      e.stopPropagation();
      e.preventDefault();
      useEditorStore.getState().beginGesture();
      begin(e, { type: "word", wordId: word.id, edge, origStart: word.start, origEnd: word.end });
    },
    [takePress, begin]
  );

  const startTrimDrag = useCallback(
    (e: ReactPointerEvent, clip: ClipSegment, edge: "in" | "out") => {
      if (!takePress(e)) return;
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
    [takePress, begin, scene.cuts]
  );

  const startPauseOpen = useCallback(
    (e: ReactPointerEvent, point: number) => {
      if (!takePress(e)) return;
      e.stopPropagation();
      e.preventDefault();
      holdScale(scale.clock.length);
      begin(e, { type: "pause-open", point, x0: scale.x(point, "before"), id: null, moved: false });
    },
    [takePress, begin, scale, holdScale]
  );

  const startPauseResize = useCallback(
    (e: ReactPointerEvent, id: number) => {
      const span = scale.clock.span(id);
      if (!span || !takePress(e)) return;
      e.stopPropagation();
      e.preventDefault();
      const store = useEditorStore.getState();
      store.selectInsertion(id);
      store.beginGesture();
      holdScale(scale.clock.length);
      begin(e, { type: "pause-resize", id, x0: span.start * scale.pps });
    },
    [takePress, begin, scale, holdScale]
  );

  return {
    /** The drag under way, or null. */
    dragging,
    hover,
    /** A section being dragged to move it. */
    ghost,
    /** A gap a tap picked (touch screens), whose grip shows. */
    tappedGap,
    pointAt,
    onBackgroundPointerDown,
    onDoubleClick,
    onPointerMove,
    onPointerLeave,
    startChipPress,
    startRangeEdge,
    startMarkerDrag,
    startPausePress,
    startCopyTrim,
    startWordDrag,
    startTrimDrag,
    startPauseOpen,
    startPauseResize,
  };
}
