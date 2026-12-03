"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type UIEvent,
} from "react";

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 256;
/** Wheel-zoom sensitivity (higher = faster zoom per scroll tick). */
const ZOOM_SPEED = 0.0028;

/**
 * Where to scroll so track pixel `px` shows in a window `width` wide, or
 * null when it already does: a little room behind it, more ahead.
 */
function scrollToShow(px: number, scrollLeft: number, width: number): number | null {
  return px < scrollLeft + 24 || px > scrollLeft + width - 96 ? Math.max(0, px - 96) : null;
}

/**
 * The timeline's viewport: its size, zoom and horizontal scroll, and the
 * scale they give (pixels per second). Hides:
 * - measuring the track (ResizeObserver on `outerRef`);
 * - vertical wheel / pinch zoom anchored at the pointer, from a non-passive
 *   listener that reads live mirrors (so it never sees a stale zoom), with
 *   the anchoring scroll applied once the wider track has rendered;
 *   horizontal trackpad scroll is left to native overflow;
 * - following the playhead while playing, until the user pans or zooms,
 *   which hands the window to them until the next play/pause;
 * - `reveal(t)`, which scrolls a time into view the way following does
 *   (for jumping to something off screen);
 * - telling those scrolls from the user's own (`onScroll` returns which).
 * Attach `outerRef` to the box the canvas fills, `scrollRef` and `onScroll`
 * to the scroller over it. `duration` is the track's length; `fitDuration`
 * (default: the same) is what zoom 1 fits, which a drag that lengthens the
 * track holds still so the scale doesn't shift under the pointer.
 */
export function useTimelineViewport({
  duration,
  fitDuration = duration,
  currentTime,
  playing,
}: {
  duration: number;
  fitDuration?: number;
  currentTime: number;
  playing: boolean;
}) {
  const outerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [zoom, setZoom] = useState(1);

  const fitPps = fitDuration > 0 && width > 0 ? width / fitDuration : 50;
  const pps = fitPps * zoom;
  const totalWidth = Math.max(width, duration * pps);

  // Live mirrors for imperative wheel/drag handlers (avoid stale closures).
  const ppsRef = useRef(pps);
  const zoomRef = useRef(zoom);
  const widthRef = useRef(width);
  const durationRef = useRef(fitDuration);
  useEffect(() => {
    ppsRef.current = pps;
    zoomRef.current = zoom;
    widthRef.current = width;
    durationRef.current = fitDuration;
  });

  // Scroll position to apply after a wheel-zoom re-renders the track width.
  const pendingScrollRef = useRef<number | null>(null);

  useEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth);
      setHeight(el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Panning or zooming during playback hands the window to the user until the
  // next play/pause: `scrollLeft` the follow effect did not write is theirs.
  const userScrolledRef = useRef(false);
  const autoScrollRef = useRef<number | null>(null);
  useEffect(() => {
    userScrolledRef.current = false;
  }, [playing]);

  // Keep the playhead visible while playing.
  useEffect(() => {
    if (!playing || userScrolledRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const next = scrollToShow(currentTime * pps, el.scrollLeft, width);
    if (next === null) return;
    el.scrollLeft = next;
    autoScrollRef.current = el.scrollLeft;
  }, [currentTime, playing, pps, width]);

  // Scroll a time into view, as following does, so it doesn't count as the user's pan.
  const reveal = useCallback((t: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const next = scrollToShow(t * ppsRef.current, el.scrollLeft, widthRef.current);
    if (next === null) return;
    el.scrollLeft = next;
    autoScrollRef.current = el.scrollLeft;
  }, []);

  // Vertical wheel / pinch zooms (anchored at the pointer); horizontal
  // trackpad side-scroll pans via native overflow-x. Non-passive so zoom
  // can preventDefault.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (durationRef.current <= 0) return;
      // Horizontal intent → pan: don't preventDefault, let native scroll run.
      if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const curZoom = zoomRef.current;
      const curPps = ppsRef.current;
      if (curPps <= 0) return;
      const rect = el.getBoundingClientRect();
      const pointerX = e.clientX - rect.left;
      const tAnchor = (el.scrollLeft + pointerX) / curPps;
      const nextZoom = Math.min(
        MAX_ZOOM,
        Math.max(MIN_ZOOM, curZoom * Math.exp(-e.deltaY * ZOOM_SPEED))
      );
      if (nextZoom === curZoom) return;
      const fit =
        widthRef.current > 0 && durationRef.current > 0
          ? widthRef.current / durationRef.current
          : 50;
      const nextPps = fit * nextZoom;
      pendingScrollRef.current = Math.max(0, tAnchor * nextPps - pointerX);
      setZoom(nextZoom);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Apply the anchor-preserving scroll once wheel-zoom has re-rendered.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || pendingScrollRef.current == null) return;
    el.scrollLeft = pendingScrollRef.current;
    pendingScrollRef.current = null;
    setScrollLeft(el.scrollLeft);
  }, [zoom]);

  /** Mirror a scroll; returns whether it was the user's (not following or `reveal`). */
  const onScroll = useCallback((e: UIEvent<HTMLDivElement>): boolean => {
    const next = e.currentTarget.scrollLeft;
    const byUser = autoScrollRef.current == null || Math.abs(next - autoScrollRef.current) > 1;
    if (byUser) userScrolledRef.current = true;
    autoScrollRef.current = null;
    setScrollLeft(next);
    return byUser;
  }, []);

  return { outerRef, scrollRef, width, height, scrollLeft, zoom, setZoom, pps, totalWidth, onScroll, reveal };
}
