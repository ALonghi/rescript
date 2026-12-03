"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useEditorStore } from "@/lib/store";
import { getActiveSceneBoundaries, getClipSegments, getKeepRanges } from "@/lib/edits";
import { selectEditClock, selectPlacedInsertions, selectSequence, selectTrackClock } from "@/lib/editPlan";
import { markerTrack } from "@/lib/markers";
import { rangeTrack } from "@/lib/trackRange";
import { isInModalDialog, isTypingTarget } from "@/lib/keyboard";
import { useCutRanges } from "@/hooks/useCutRanges";
import { useIsDark } from "@/hooks/useIsDark";
import { RULER_H, WORDBAR_H, trackScale, laneAt } from "./timeline/geometry";
import { paintTimeline } from "./timeline/paintTimeline";
import AudioChangesControl from "./timeline/audio/AudioChangesControl";
import { useHeardGain } from "./timeline/audio/audioView";
import ChangeMarks from "./timeline/audio/ChangeMarks";
import TimelineContextMenu, { type OpenMenu } from "./timeline/TimelineContextMenu";
import TimelineCopies from "./timeline/TimelineCopies";
import TimelineEditButtons from "./timeline/TimelineEditButtons";
import TimelineEdits from "./timeline/TimelineEdits";
import TimelineMarkers from "./timeline/TimelineMarkers";
import TimelineMenuPreview from "./timeline/TimelineMenuPreview";
import TimelinePauses from "./timeline/TimelinePauses";
import TimelineRange from "./timeline/TimelineRange";
import TimelineRetakeMarkers from "./timeline/TimelineRetakeMarkers";
import TimelineSpeed from "./timeline/TimelineSpeed";
import TimelineTransport, { TimelineTime } from "./timeline/TimelineTransport";
import TimelineWordChips from "./timeline/TimelineWordChips";
import TimelineZoom, { ZoomHint } from "./timeline/TimelineZoom";
import { timelineMenu, type MenuPreview } from "./timeline/timelineMenu";
import { targetSpanX, timelineTargetAt, type TargetScene, type TimelineTarget } from "./timeline/targets";
import { HANDLE_VIS_PPS, seekToX, selectTarget, useTimelinePointer } from "./timeline/useTimelinePointer";
import { useTimelineViewport } from "./timeline/useTimelineViewport";

/** The menu entries for `target`, from the editor as it stands. */
function menuEntries(target: TimelineTarget, scene: TargetScene) {
  const s = useEditorStore.getState();
  return timelineMenu({
    target,
    words: s.words,
    clips: scene.clips,
    cuts: scene.cuts,
    sceneBoundaries: s.sceneBoundaries,
    pauses: selectPlacedInsertions(s),
    regions: s.volumeRegions,
    duration: s.duration,
    playhead: s.insertPlayhead ? null : s.currentTime,
    range: s.timeRange,
    markers: s.markers,
    clock: selectTrackClock(s),
    edit: selectEditClock(s),
    editedLength: selectSequence(s).length,
  });
}

/** What the keyboard's menu key acts on: the selection, else what's at the playhead. */
function keyboardTarget(scene: TargetScene): TimelineTarget {
  const s = useEditorStore.getState();
  if (s.selectedMarkerId !== null) return { kind: "marker", id: s.selectedMarkerId };
  if (s.timeRange) return { kind: "range" };
  if (s.selectedInsertionId !== null) return { kind: "pause", id: s.selectedInsertionId };
  if (s.insertPlayhead) {
    const copy = s.insertions.find((i) => i.id === s.insertPlayhead!.id && i.fill.kind === "range");
    return copy ? { kind: "copy", id: copy.id, offset: s.insertPlayhead.offset } : { kind: "pause", id: s.insertPlayhead.id };
  }
  if (s.selectedCutIndex !== null) return { kind: "cut", index: s.selectedCutIndex, time: s.currentTime };
  const clip = scene.clips.find((c) => c.index === s.selectedClipIndex);
  if (clip) {
    const inside = s.currentTime > clip.start && s.currentTime < clip.end;
    return { kind: "clip", index: clip.index, time: inside ? s.currentTime : (clip.start + clip.end) / 2 };
  }
  return timelineTargetAt(scene.scale.x(s.currentTime), "track", scene);
}

/** Where a target sits on the track (px): the selection and markers, which `targetSpanX` leaves to the timeline. */
function keyboardTargetX(target: TimelineTarget, scene: TargetScene): { left: number; width: number } | null {
  const s = useEditorStore.getState();
  const { scale } = scene;
  if (target.kind === "range") {
    const span = s.timeRange ? rangeTrack(scale.clock, s.timeRange) : null;
    return span ? { left: span.start * scale.pps, width: (span.end - span.start) * scale.pps } : null;
  }
  if (target.kind === "marker") {
    const m = s.markers.find((x) => x.id === target.id);
    return m ? { left: markerTrack(m, selectPlacedInsertions(s), scale.clock, selectEditClock(s)) * scale.pps, width: 0 } : null;
  }
  return targetSpanX(target, scene);
}

export default function Timeline() {
  const waveform = useEditorStore((s) => s.waveform);
  const sceneBoundaries = useEditorStore((s) => s.sceneBoundaries);
  const words = useEditorStore((s) => s.words);
  const duration = useEditorStore((s) => s.duration);
  const currentTime = useEditorStore((s) => s.currentTime);
  const insertPlayhead = useEditorStore((s) => s.insertPlayhead);
  const playing = useEditorStore((s) => s.playing);
  const selectedClipIndex = useEditorStore((s) => s.selectedClipIndex);
  const selectedCutIndex = useEditorStore((s) => s.selectedCutIndex);
  const status = useEditorStore((s) => s.status);
  const clock = useEditorStore(selectTrackClock);

  const cuts = useCutRanges();
  const keeps = useMemo(() => getKeepRanges(cuts, duration), [cuts, duration]);
  const clips = useMemo(() => getClipSegments(keeps, sceneBoundaries), [keeps, sceneBoundaries]);
  /** Splits that divide two touching clips — the joinable ones — unless a pause has opened them up. */
  const splits = useMemo(
    () =>
      getActiveSceneBoundaries(sceneBoundaries, keeps).filter(
        (b) => !clock.spans.some((s) => s.insertion.point === b.time)
      ),
    [sceneBoundaries, keeps, clock]
  );

  // The playhead on the track: inside a pause, or at the media's time.
  const span = insertPlayhead ? clock.span(insertPlayhead.id) : null;
  const playheadTrack = span ? span.start + insertPlayhead!.offset : clock.toTrack(currentTime);
  // Held through a drag that resizes a pause, so the scale stays put under the pointer.
  const [heldLength, setHeldLength] = useState<number | null>(null);
  const { outerRef, scrollRef, width, height, scrollLeft, zoom, setZoom, pps, totalWidth, onScroll, reveal } =
    useTimelineViewport({
      duration: clock.length,
      fitDuration: heldLength ?? clock.length,
      currentTime: playheadTrack,
      playing,
    });
  const scale = useMemo(() => trackScale(clock, pps), [clock, pps]);
  const scene = useMemo<TargetScene>(() => ({ scale, words, clips, cuts, splits }), [scale, words, clips, cuts, splits]);
  const revealTime = useCallback((t: number) => reveal(clock.toTrack(t)), [reveal, clock]);

  const sceneRef = useRef(scene);
  useEffect(() => {
    sceneRef.current = scene;
  }, [scene]);
  const [menu, setMenu] = useState<(OpenMenu & { target: TimelineTarget }) | null>(null);
  const [preview, setPreview] = useState<MenuPreview | null>(null);
  const openMenu = useCallback((target: TimelineTarget, x: number, y: number, keyboard: boolean) => {
    const entries = menuEntries(target, sceneRef.current);
    if (entries.length > 0) setMenu({ x, y, entries, keyboard, target });
  }, []);
  /** An entry that keeps the menu open (a volume step) changed the edit: decide its entries again. */
  const refreshMenu = useCallback(() => {
    setMenu((m) => {
      if (!m) return m;
      const entries = menuEntries(m.target, sceneRef.current);
      return entries.length > 0 ? { ...m, entries } : null;
    });
  }, []);

  const pointer = useTimelinePointer({
    scrollRef,
    scene,
    onLongPress: (clientX, clientY) => openMenuAtRef.current(clientX, clientY),
    holdScale: setHeldLength,
  });
  const { pointAt } = pointer;

  /**
   * Right-click or long-press: on a marker, or inside the selected range,
   * that; else select what's under the point (Finder-style). Then offer what
   * applies.
   */
  const openMenuAt = useCallback(
    (clientX: number, clientY: number, markerId: number | null = null) => {
      const { x, y } = pointAt(clientX, clientY);
      const lane = laneAt(y);
      const current = sceneRef.current;
      const range = useEditorStore.getState().timeRange;
      const span = range ? rangeTrack(current.scale.clock, range) : null;
      const u = x / current.scale.pps;
      const target: TimelineTarget =
        markerId !== null
          ? { kind: "marker", id: markerId }
          : span && lane !== "ruler" && u >= span.start && u <= span.end
            ? { kind: "range" }
            : timelineTargetAt(x, lane === "ruler" ? "track" : lane, current);
      selectTarget(target);
      openMenu(target, clientX, clientY, false);
    },
    [pointAt, openMenu]
  );
  const openMenuAtRef = useRef(openMenuAt);
  useEffect(() => {
    openMenuAtRef.current = openMenuAt;
  }, [openMenuAt]);

  // Shift+F10 / the menu key: the menu for the selection, hung under it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu")) return;
      if (isTypingTarget(e.target) || isInModalDialog(e.target)) return;
      if (useEditorStore.getState().status !== "ready" || !scrollRef.current) return;
      e.preventDefault();
      const current = sceneRef.current;
      const target = keyboardTarget(current);
      const at = keyboardTargetX(target, current);
      const el = scrollRef.current;
      const rect = el.getBoundingClientRect();
      const mid = at ? at.left + at.width / 2 : current.scale.x(useEditorStore.getState().currentTime);
      if (mid < el.scrollLeft || mid > el.scrollLeft + el.clientWidth) reveal(mid / current.scale.pps);
      const x = Math.min(rect.right - 8, Math.max(rect.left + 8, rect.left + mid - el.scrollLeft));
      openMenu(target, x, rect.top + RULER_H + WORDBAR_H + 6, true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openMenu, reveal, scrollRef]);

  const closeMenu = useCallback(() => {
    setMenu(null);
    setPreview(null);
  }, []);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dark = useIsDark();
  const gain = useHeardGain();
  const ready = status === "ready" && duration > 0;
  const { hover, dragging } = pointer;

  // Draw ruler + waveform + cut overlay + clip tint for the visible window.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width === 0 || height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    paintTimeline(ctx, {
      width,
      height,
      scale,
      scrollLeft,
      duration,
      waveform,
      cuts,
      clips,
      selectedClipIndex,
      hoveredClipIndex: hover.clip,
      selectedCutIndex,
      hoveredCutIndex: hover.cut,
      dark,
      gain,
    });
  }, [waveform, cuts, clips, duration, scale, scrollLeft, width, height, selectedClipIndex, hover.clip, selectedCutIndex, hover.cut, dark, gain]);

  // A press on a pause selects it and puts the playhead in it, where pressed.
  const onPauseDown = useCallback(
    (e: ReactPointerEvent, id: number, clientX: number) => {
      e.stopPropagation();
      useEditorStore.getState().selectInsertion(id);
      seekToX(scale, pointAt(clientX, 0).x);
    },
    [scale, pointAt]
  );

  const playheadX = playheadTrack * pps - scrollLeft;
  const cursor = !dragging
    ? hover.movable
      ? "grab"
      : "default"
    : dragging === "move"
      ? "grabbing"
      : dragging === "select"
        ? "default"
        : dragging === "seek" || dragging === "pause-open"
          ? "col-resize"
          : "ew-resize";

  return (
    <footer data-playback className="flex h-48 shrink-0 flex-col border-t border-zinc-200 bg-white sm:h-52 dark:border-zinc-800 dark:bg-zinc-900">
      {/* Mobile wraps the transport onto its own row; from `sm` up it is
          absolutely centred so it stays put as the side groups change width. */}
      <div className="relative flex shrink-0 flex-wrap items-center gap-x-2 border-b border-zinc-100 px-2.5 sm:h-10 sm:flex-nowrap dark:border-zinc-800">
        <div className="order-1 flex h-9 min-w-0 flex-1 items-center gap-2 sm:h-auto">
          <TimelineTime currentTime={currentTime} cuts={cuts} duration={duration} />
          <AudioChangesControl reveal={revealTime} />
          <ZoomHint pps={pps} ready={ready} />
        </div>

        <div className="order-3 -mx-2.5 flex h-9 w-[calc(100%+1.25rem)] items-center justify-center border-t border-zinc-100 sm:absolute sm:left-1/2 sm:top-1/2 sm:order-2 sm:mx-0 sm:h-auto sm:w-auto sm:-translate-x-1/2 sm:-translate-y-1/2 sm:border-t-0 dark:border-zinc-800">
          <TimelineTransport ready={ready} />
        </div>

        <div className="order-2 flex h-9 items-center justify-end gap-1 sm:order-3 sm:h-auto sm:flex-1">
          <TimelineEditButtons ready={ready} cuts={cuts} clips={clips} />
          <TimelineZoom zoom={zoom} setZoom={setZoom} />
        </div>
      </div>

      <div ref={outerRef} className="relative min-h-0 flex-1">
        <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />

        <div
          ref={scrollRef}
          onScroll={(e) => {
            // A pan takes the menu's place away; scrolling to show it (Shift+F10's reveal) doesn't.
            if (onScroll(e) && menu) closeMenu();
          }}
          onPointerDown={pointer.onBackgroundPointerDown}
          onPointerMove={pointer.onPointerMove}
          onPointerLeave={pointer.onPointerLeave}
          onContextMenu={(e) => {
            e.preventDefault();
            const marker = (e.target as HTMLElement).closest<HTMLElement>("[data-marker]");
            if (ready) openMenuAt(e.clientX, e.clientY, marker ? Number(marker.dataset.marker) : null);
          }}
          className="scrollbar-thin absolute inset-0 touch-none overflow-x-auto overflow-y-hidden select-none"
          style={{ cursor }}
        >
          <div className="relative h-full" style={{ width: totalWidth }}>
            <TimelineRetakeMarkers scale={scale} scrollLeft={scrollLeft} width={width} playing={playing} scrollRef={scrollRef} />
            <TimelineCopies scale={scale} scrollLeft={scrollLeft} width={width} onEdgeDown={pointer.startCopyTrim} />
            <TimelineSpeed scale={scale} scrollLeft={scrollLeft} width={width} />
            <ChangeMarks scale={scale} scrollLeft={scrollLeft} width={width} />
            <TimelineEdits
              scale={scale}
              clips={clips}
              cuts={cuts}
              splits={splits}
              hoveredClip={hover.clip}
              hoveredSplit={hover.split}
              hiddenSplit={preview?.kind === "join" ? preview.id : null}
              onTrimDown={pointer.startTrimDrag}
            />
            <TimelinePauses
              scale={scale}
              scrollLeft={scrollLeft}
              width={width}
              hovered={hover.pause}
              gap={dragging ? null : (hover.gap ?? pointer.tappedGap)}
              onResizeDown={pointer.startPauseResize}
              onOpenDown={pointer.startPauseOpen}
              onBlockDown={onPauseDown}
            />
            <TimelineWordChips
              scale={scale}
              scrollLeft={scrollLeft}
              width={width}
              cuts={cuts}
              clips={clips}
              showHandles={pps >= HANDLE_VIS_PPS}
              onEdgeDown={pointer.startWordDrag}
              onChipDown={pointer.startChipPress}
            />
            <TimelineRange scale={scale} ghost={pointer.ghost} onEdgeDown={pointer.startRangeEdge} />
            <TimelineMarkers scale={scale} scrollLeft={scrollLeft} width={width} onMarkerDown={pointer.startMarkerDrag} />
            <TimelineMenuPreview preview={preview} scale={scale} clips={clips} sceneBoundaries={sceneBoundaries} />
          </div>
        </div>

        {playheadX >= -2 && playheadX <= width + 2 && (
          <div
            className="pointer-events-none absolute top-0 bottom-0 z-20 w-px bg-zinc-900/90 dark:bg-zinc-100/90"
            style={{ transform: `translateX(${playheadX}px)` }}
          >
            <div className="absolute -top-px left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-sm bg-zinc-900 shadow-sm shadow-zinc-900/30 [clip-path:polygon(0_0,100%_0,100%_55%,50%_100%,0_55%)] dark:bg-zinc-100 dark:shadow-black/40" />
          </div>
        )}
      </div>
      {menu && <TimelineContextMenu menu={menu} onClose={closeMenu} onPreview={setPreview} onRefresh={refreshMenu} />}
    </footer>
  );
}
