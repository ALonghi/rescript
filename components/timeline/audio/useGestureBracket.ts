"use client";

import { useCallback, useEffect, useRef } from "react";
import { useEditorStore } from "@/lib/store";

/** Key presses closer together than this are one adjustment (one undo step). */
const KEY_BURST_MS = 700;

/**
 * One undo step per drag or burst of key presses: the store's edit gesture
 * brackets every change in between. `begin` on press (or key down), `end` on
 * release, `endSoon` after a key, so a burst coalesces. Always closed again:
 * on release anywhere, and if the control goes away mid-drag.
 */
export function useGestureBracket() {
  const active = useRef(false);
  const timer = useRef(0);
  const begin = useCallback(() => {
    window.clearTimeout(timer.current);
    if (active.current) return;
    active.current = true;
    useEditorStore.getState().beginGesture();
  }, []);
  const end = useCallback(() => {
    window.clearTimeout(timer.current);
    if (!active.current) return;
    active.current = false;
    useEditorStore.getState().endGesture();
  }, []);
  const endSoon = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(end, KEY_BURST_MS);
  }, [end]);
  useEffect(() => {
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      end();
    };
  }, [end]);
  return { begin, end, endSoon };
}

/** Keys that step a slider. */
export const STEP_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
]);
