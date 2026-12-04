"use client";

import { memo, type PointerEvent as ReactPointerEvent } from "react";
import { Merge } from "lucide-react";
import { isCopy } from "@/lib/insertions";
import type { MessageKey } from "@/lib/i18n/messages/en";
import { useEditorStore } from "@/lib/store";
import type { ClipSegment, SceneBoundary, TimeRange } from "@/lib/types";
import { useI18n } from "../I18nProvider";
import { RULER_H, SELECTION_INSET, spanX, trackSplits, WORDBAR_H, type TrackScale } from "./geometry";

/**
 * The edit's own marks over the track: a join button on the split under the
 * pointer (between two clips, or inside a pause or a copy), the selected
 * cut's outline, and the trim handles on the selected or hovered clip (with
 * the selected one's outline).
 */
function TimelineEdits({
  scale,
  clips,
  cuts,
  splits,
  hoveredClip,
  hoveredSplit,
  hiddenSplit,
  hoveredInsertionSplit,
  hiddenInsertionSplit,
  onTrimDown,
}: {
  scale: TrackScale;
  clips: ClipSegment[];
  cuts: TimeRange[];
  splits: SceneBoundary[];
  hoveredClip: number | null;
  hoveredSplit: number | null;
  /** A split whose marker a menu preview hides (it's about to be joined). */
  hiddenSplit: number | null;
  /** The split inside a pause or a copy under the pointer, by its second half; and one a menu preview hides. */
  hoveredInsertionSplit: number | null;
  hiddenInsertionSplit: number | null;
  onTrimDown: (e: ReactPointerEvent, clip: ClipSegment, edge: "in" | "out") => void;
}) {
  const selectedClipIndex = useEditorStore((s) => s.selectedClipIndex);
  const selectedCutIndex = useEditorStore((s) => s.selectedCutIndex);
  const cut = selectedCutIndex != null ? cuts[selectedCutIndex] : undefined;
  const { t } = useI18n();
  const inside = trackSplits(scale.clock).find(
    (s) => s.second.insertion.id === hoveredInsertionSplit && s.second.insertion.id !== hiddenInsertionSplit
  );

  return (
    <>
      {splits.map((b) => {
        if (b.id === hiddenSplit || hoveredSplit !== b.id) return null;
        return (
          <JoinButton
            key={`split-${b.id}`}
            x={scale.x(b.time, "before")}
            title={t("timeline.joinClips")}
            label="transcript.joinClips"
            onJoin={() => useEditorStore.getState().removeSceneBoundary(b.id)}
          />
        );
      })}
      {inside && (
        <JoinButton
          x={inside.second.start * scale.pps}
          label={isCopy(inside.first.insertion) ? "timeline.menu.joinCopies" : "timeline.menu.joinPauses"}
          onJoin={() => useEditorStore.getState().joinInsertions(inside.first.insertion.id, inside.second.insertion.id)}
        />
      )}

      {cut && (
        <div
          className="pointer-events-none absolute z-[4] rounded-sm ring-1 ring-red-400/55 dark:ring-red-300/50"
          style={{
            ...widthAtLeast(spanX(scale, cut.start, cut.end), 2),
            top: RULER_H + WORDBAR_H + SELECTION_INSET,
            bottom: SELECTION_INSET,
          }}
        />
      )}

      {clips.map((clip) => {
        if (clip.index !== selectedClipIndex && clip.index !== hoveredClip) return null;
        const selected = clip.index === selectedClipIndex;
        const span = spanX(scale, clip.start, clip.end);
        return (
          <div key={`trim-${clip.id}`}>
            <TrimHandle x={span.left} selected={selected} title={t("timeline.trimStart")} onDown={(e) => onTrimDown(e, clip, "in")} />
            <TrimHandle
              x={span.left + span.width}
              selected={selected}
              title={t("timeline.trimEnd")}
              onDown={(e) => onTrimDown(e, clip, "out")}
            />
            {selected && (
              <div
                className="pointer-events-none absolute z-[4] rounded-sm ring-1 ring-indigo-400/55 dark:ring-indigo-300/50"
                style={{
                  ...widthAtLeast(span, 2),
                  top: RULER_H + WORDBAR_H + SELECTION_INSET,
                  bottom: SELECTION_INSET,
                }}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

function widthAtLeast(span: { left: number; width: number }, min: number) {
  return { left: span.left, width: Math.max(min, span.width) };
}

/** The join button on a split at track x, in the middle of the track lane. */
function JoinButton({ x, title, label, onJoin }: { x: number; title?: string; label: MessageKey; onJoin: () => void }) {
  const { t } = useI18n();
  return (
    <div
      className="pointer-events-none absolute z-[8] flex w-[18px] -translate-x-1/2 items-center justify-center"
      style={{ left: x, top: RULER_H + WORDBAR_H + 4, bottom: 0 }}
    >
      <button
        type="button"
        data-tl-interactive
        title={title ?? t(label)}
        aria-label={t(label)}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onJoin();
        }}
        className="pointer-events-auto flex h-4 w-4 cursor-pointer items-center justify-center rounded-full border border-zinc-300 bg-white text-zinc-500 shadow-sm transition hover:border-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-400 dark:hover:border-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
      >
        <Merge size={9} />
      </button>
    </div>
  );
}

function TrimHandle({
  x,
  selected,
  title,
  onDown,
}: {
  x: number;
  selected: boolean;
  title: string;
  onDown: (e: ReactPointerEvent) => void;
}) {
  return (
    <div
      data-tl-interactive
      onPointerDown={(e) => {
        if (e.button === 0) onDown(e);
      }}
      className="tl-trim-handle absolute z-[7] -translate-x-1/2 cursor-ew-resize"
      style={{ left: x, top: RULER_H + WORDBAR_H + 4, bottom: 4, opacity: selected ? 1 : 0.7 }}
      title={title}
    >
      <div
        className={`h-full w-1 rounded-full transition-all duration-150 ${
          selected ? "bg-indigo-500 shadow-[0_0_0_3px_rgba(99,102,241,0.2)]" : "bg-indigo-400/80"
        }`}
      />
    </div>
  );
}

export default memo(TimelineEdits);
