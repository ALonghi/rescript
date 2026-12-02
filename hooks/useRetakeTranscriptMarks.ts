"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { selectRetakeSuggestions, useEditorStore } from "@/lib/store";
import type { RetakeSuggestion } from "@/lib/retakes";
import type { Word } from "@/lib/types";
import { buildRetakeMarks } from "@/components/retakes/reviewModel";
import { focusRetake } from "@/components/retakes/reviewCommands";

/** The transcript's floating header covers the top of the scroller. */
const HEADER_H = 40;
/** Room kept between a focused suggestion and the header or the panel. */
const MARGIN = 20;

/**
 * Bring a suggestion (cut through kept take) into the part of the transcript
 * the header and the review panel leave visible. Already visible: left alone.
 * Instant, not smooth: it follows J / K presses that arrive in bursts.
 */
function scrollIntoBand(scroller: HTMLElement, suggestion: RetakeSuggestion, inset: number) {
  const lastId = suggestion.keepWordIds.at(-1) ?? suggestion.cutWordIds.at(-1);
  const first = scroller.querySelector(`[data-wid="${suggestion.cutWordIds[0]}"]`);
  const last = scroller.querySelector(`[data-wid="${lastId}"]`) ?? first;
  if (!first || !last) return;
  const a = first.getBoundingClientRect();
  const b = last.getBoundingClientRect();
  const top = Math.min(a.top, b.top);
  const bottom = Math.max(a.bottom, b.bottom);
  const view = scroller.getBoundingClientRect();
  const bandTop = view.top + HEADER_H + MARGIN;
  const bandBottom = view.bottom - inset - MARGIN;
  if (top >= bandTop && bottom <= bandBottom) return;
  const delta =
    bottom - top > bandBottom - bandTop
      ? top - bandTop
      : (top + bottom) / 2 - (bandTop + bandBottom) / 2;
  scroller.scrollTo({ top: scroller.scrollTop + delta });
}

/**
 * The transcript side of the retake review:
 * - `marks`: how each highlighted word takes part (null while closed, so the
 *   transcript stays clean outside the review);
 * - `claimWordClick`: a click on a highlighted suggestion that isn't focused
 *   focuses it instead of selecting the word (a second click selects);
 * - `panelRef` / `inset`: measures the review panel floating over the bottom
 *   of the transcript, so the text can scroll clear of it;
 * - keeps the focused suggestion scrolled into view.
 */
export function useRetakeTranscriptMarks(scrollRef: RefObject<HTMLElement | null>) {
  const open = useEditorStore((s) => s.retakeReview.open);
  const activeId = useEditorStore((s) => s.retakeReview.activeId);
  const suggestions = useEditorStore(selectRetakeSuggestions);

  const marks = useMemo(
    () => (open ? buildRetakeMarks(suggestions, activeId) : null),
    [open, suggestions, activeId]
  );
  const marksRef = useRef(marks);
  useEffect(() => {
    marksRef.current = marks;
  }, [marks]);

  // How much of the transcript's bottom the panel covers (height + offset).
  const [inset, setInset] = useState(0);
  const panelRef = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    const measure = () =>
      setInset(el.offsetHeight + (parseFloat(getComputedStyle(el).bottom) || 0));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      setInset(0);
    };
  }, []);

  // Once per newly focused suggestion, after the panel has been measured.
  const scrolledForRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      scrolledForRef.current = null;
      return;
    }
    const scroller = scrollRef.current;
    const active = activeId ? suggestions.find((r) => r.id === activeId) : undefined;
    if (!scroller || !active || inset === 0 || scrolledForRef.current === active.id) return;
    scrolledForRef.current = active.id;
    scrollIntoBand(scroller, active, inset);
  }, [open, activeId, suggestions, inset, scrollRef]);

  const claimWordClick = useCallback((word: Word): boolean => {
    const mark = marksRef.current?.get(word.id);
    if (!mark || mark.active) return false;
    // The end of a drag-select also clicks a word; that's a selection.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return false;
    focusRetake(mark.id, { seek: true });
    return true;
  }, []);

  return { marks, claimWordClick, panelRef, inset };
}
