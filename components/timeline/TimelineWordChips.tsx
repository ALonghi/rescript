"use client";

import { Fragment, memo, useMemo, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cutRangeAt, isWordCutOut } from "@/lib/edits";
import { isDisfluencyPlaceholder } from "@/lib/disfluencies";
import { useEditorStore } from "@/lib/store";
import type { ClipSegment, TimeRange, Word } from "@/lib/types";
import { useI18n } from "../I18nProvider";
import { MIN_CHIP_PX, RULER_H, spanPieces, WORDBAR_H, type TrackScale } from "./geometry";

/**
 * The word lane: a chip per word in view, struck through when it's cut. A
 * press seeks to the word; a click selects it (the transcript mirrors that),
 * kept words their clip too and cut ones their cut, so Delete / Restore act
 * on them; a drag across chips selects those words. Zoomed in far enough
 * (`showHandles`), a chip's edges retime it.
 */
function TimelineWordChips({
  scale,
  scrollLeft,
  width,
  cuts,
  clips,
  showHandles,
  onEdgeDown,
  onChipDown,
}: {
  scale: TrackScale;
  scrollLeft: number;
  /** Visible width, for culling. */
  width: number;
  cuts: TimeRange[];
  clips: ClipSegment[];
  showHandles: boolean;
  onEdgeDown: (e: ReactPointerEvent, word: Word, edge: "start" | "end") => void;
  /** A press on a chip's body: `click` is what a click on it selects. */
  onChipDown: (e: ReactPointerEvent, word: Word, click: () => void) => void;
}) {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const selectedWordIds = useEditorStore((s) => s.selectedWordIds);
  const [hoveredId, setHoveredId] = useState<number | null>(null);

  const visible = useMemo(() => {
    const t0 = scale.at(scrollLeft).t - 1;
    const t1 = scale.at(scrollLeft + width).t + 1;
    return words.filter((w) => w.end >= t0 && w.start <= t1);
  }, [words, scale, scrollLeft, width]);

  return (
    <>
      {visible.map((w) => {
        // A word a pause or copy plays in the middle of: the chip before it, the rest after.
        const [span, ...rest] = spanPieces(scale, w.start, w.end);
        const wWidth = Math.max(MIN_CHIP_PX, span.width - 1);
        const hovered = hoveredId === w.id;
        const cutOut = isWordCutOut(w, cuts);
        const selected = selectedWordIds.includes(w.id);
        const placeholder = isDisfluencyPlaceholder(w.text);
        const handles = showHandles && (hovered || wWidth > 28);
        const look = cutOut
          ? "border-red-200/90 bg-red-50/95 dark:border-red-900/90 dark:bg-red-950/60"
          : selected
            ? "border-indigo-300 bg-indigo-100/70 dark:border-indigo-500/60 dark:bg-indigo-950/50"
            : "border-zinc-200/90 bg-white/95 dark:border-zinc-700/90 dark:bg-zinc-800/95";
        return (
          <Fragment key={w.id}>
            {rest.map((piece) => (
              <div
                key={piece.left}
                aria-hidden
                className={`pointer-events-none absolute z-[3] rounded-md border ${look}`}
                style={{ left: piece.left, top: RULER_H + 5, width: Math.max(MIN_CHIP_PX, piece.width - 1), height: WORDBAR_H - 10 }}
              />
            ))}
            <div
              data-tl-interactive
              className={`tl-word absolute z-[3] flex items-center overflow-hidden rounded-md border text-[10px] leading-none transition-[box-shadow,background-color,border-color] duration-150 ${
                cutOut
                  ? "border-red-200/90 bg-red-50/95 text-red-400 line-through dark:border-red-900/90 dark:bg-red-950/60 dark:text-red-400"
                  : selected
                    ? "border-indigo-300 bg-indigo-100/70 text-zinc-800 dark:border-indigo-500/60 dark:bg-indigo-950/50 dark:text-zinc-100"
                    : placeholder
                      ? hovered
                        ? "border-amber-300/90 bg-amber-50 text-amber-800 shadow-sm shadow-amber-500/10 dark:border-amber-700/80 dark:bg-amber-950/50 dark:text-amber-300"
                        : "border-amber-200/90 bg-amber-50/90 text-amber-700/90 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-400/90"
                      : hovered
                        ? "border-neutral-300 bg-white text-zinc-700 shadow-sm shadow-neutral-500/10 dark:border-neutral-600 dark:bg-zinc-800 dark:text-zinc-200 dark:shadow-black/20"
                        : "border-zinc-200/90 bg-white/95 text-zinc-600 dark:border-zinc-700/90 dark:bg-zinc-800/95 dark:text-zinc-300"
              } ${selected ? "ring-1 ring-indigo-400/80" : ""}`}
              style={{ left: span.left, top: RULER_H + 5, width: wWidth, height: WORDBAR_H - 10 }}
              title={
                placeholder
                  ? showHandles
                    ? t("timeline.hesitationAdjust")
                    : t("timeline.hesitationCut")
                  : showHandles
                    ? t("timeline.dragTiming", { word: w.text })
                    : w.text
              }
              onPointerEnter={() => setHoveredId(w.id)}
              onPointerLeave={() => setHoveredId((id) => (id === w.id ? null : id))}
              onPointerDown={(e) => {
                // The chip body seeks to the word's start and, as a click, selects it
                // (a drag selects the words it crosses); an edge retimes it.
                if (e.button !== 0 || (e.target as HTMLElement).dataset.edge) return;
                onChipDown(e, w, () => {
                  const store = useEditorStore.getState();
                  store.setSelectedWords([w.id]);
                  if (cutOut) {
                    const cut = cutRangeAt(w.start + (w.end - w.start) / 2, cuts);
                    const cutIdx = cut
                      ? cuts.findIndex((c) => Math.abs(c.start - cut.start) < 1e-4 && Math.abs(c.end - cut.end) < 1e-4)
                      : -1;
                    if (cutIdx >= 0) store.setSelectedCutIndex(cutIdx);
                    else {
                      store.setSelectedCutIndex(null);
                      store.setSelectedClipIndex(null);
                    }
                  } else {
                    const clip = clips.find((c) => w.start >= c.start && w.start < c.end);
                    store.setSelectedClipIndex(clip?.index ?? null);
                    store.setSelectedCutIndex(null);
                  }
                });
              }}
            >
              <span className="pointer-events-none min-w-0 flex-1 truncate px-1.5">{w.text}</span>
              {handles && (
                <>
                  <WordEdge side="start" cutOut={cutOut} hovered={hovered} onDown={(e) => onEdgeDown(e, w, "start")} />
                  {rest.length === 0 && (
                    <WordEdge side="end" cutOut={cutOut} hovered={hovered} onDown={(e) => onEdgeDown(e, w, "end")} />
                  )}
                </>
              )}
            </div>
          </Fragment>
        );
      })}
    </>
  );
}

function WordEdge({
  side,
  cutOut,
  hovered,
  onDown,
}: {
  side: "start" | "end";
  cutOut: boolean;
  hovered: boolean;
  onDown: (e: ReactPointerEvent) => void;
}) {
  const start = side === "start";
  return (
    <span
      data-edge={side}
      data-tl-interactive
      onPointerDown={onDown}
      className={`tl-word-handle absolute inset-y-0 z-10 w-1.5 cursor-ew-resize ${start ? "left-0" : "right-0"}`}
    >
      <span
        className={`absolute inset-y-1 w-0.5 rounded-full transition-all duration-150 ${start ? "left-0" : "right-0"} ${
          cutOut
            ? "bg-red-400/70"
            : hovered
              ? "bg-neutral-500 opacity-100 dark:bg-neutral-300"
              : "bg-zinc-300 opacity-0 group-hover:opacity-100 dark:bg-zinc-600"
        }`}
        style={{ opacity: hovered ? 1 : 0.55 }}
      />
    </span>
  );
}

export default memo(TimelineWordChips);
