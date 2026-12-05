"use client";

import { memo, useEffect, useRef, type RefObject } from "react";
import { selectRetakeSuggestions, useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { focusRetake } from "../retakes/reviewCommands";
import { RETAKE_KIND_LABEL, retakeReasonMessage } from "../retakes/reviewModel";
import { RULER_H, SELECTION_INSET, type TrackScale } from "./geometry";

/** Narrowest marker, so a stutter stays clickable when zoomed out. */
const MIN_MARKER_PX = 6;
/** Room kept between the focused suggestion and the edges of the view. */
const VIEW_PAD_PX = 32;

/**
 * Retake suggestions on the timeline while the review is open: a rose tick
 * along the bottom of the ruler for each one (click to focus it), and for the
 * focused one a dashed wash over its cut, with its kept take in emerald.
 * Washes don't take clicks, so seeking and selecting clips work as usual.
 * Rendered inside the scrolling track, in its coordinates (`scale`: pauses take room).
 */
function TimelineRetakeMarkers({
  scale,
  scrollLeft,
  width,
  playing,
  scrollRef,
}: {
  scale: TrackScale;
  scrollLeft: number;
  /** Visible width, for culling. */
  width: number;
  playing: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useI18n();
  const open = useEditorStore((s) => s.retakeReview.open);
  const activeId = useEditorStore((s) => s.retakeReview.activeId);
  const suggestions = useEditorStore(selectRetakeSuggestions);
  const { pps } = scale;

  // Bring a newly focused suggestion into view. While playing, following the
  // playhead (which the focus just moved there) owns the scroll position.
  const scrolledForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      scrolledForRef.current = null;
      return;
    }
    const target = activeId ? suggestions.find((r) => r.id === activeId) : undefined;
    const el = scrollRef.current;
    if (!target || !el || pps <= 0 || scrolledForRef.current === target.id) return;
    scrolledForRef.current = target.id;
    if (playing) return;
    const x0 = scale.x(target.cutStart, "after");
    const x1 = scale.x(target.keepEnd, "before");
    const view = el.clientWidth;
    if (x0 >= el.scrollLeft + VIEW_PAD_PX && x1 <= el.scrollLeft + view - VIEW_PAD_PX) return;
    el.scrollLeft =
      x1 - x0 > view - VIEW_PAD_PX * 2 ? x0 - VIEW_PAD_PX : (x0 + x1) / 2 - view / 2;
  }, [open, activeId, suggestions, pps, scale, playing, scrollRef]);

  if (!open || pps <= 0) return null;
  const t0 = scale.at(scrollLeft).t - 1;
  const t1 = scale.at(scrollLeft + width).t + 1;

  return (
    <>
      {suggestions.map((s) => {
        if (s.keepEnd < t0 || s.cutStart > t1) return null;
        const active = s.id === activeId;
        const x0 = scale.x(s.cutStart, "after");
        const x1 = scale.x(s.cutEnd, "before");
        const markerW = Math.max(MIN_MARKER_PX, x1 - x0);
        const reason = retakeReasonMessage(s.reason);
        return (
          <div key={s.id}>
            <div
              data-tl-interactive
              title={t("retakes.markerTitle", {
                kind: t(RETAKE_KIND_LABEL[s.kind]),
                reason: t(reason.key, reason.params),
              })}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.stopPropagation();
                focusRetake(s.id, { seek: true });
              }}
              className="group absolute top-0 z-[7] cursor-pointer"
              style={{ left: (x0 + x1) / 2 - markerW / 2, width: markerW, height: RULER_H }}
            >
              <span
                className={`absolute inset-x-0 rounded-full transition-colors duration-150 ${
                  active
                    ? "bottom-[2px] h-[5px] bg-rose-500 dark:bg-rose-400"
                    : "bottom-[3px] h-[3px] bg-rose-400/70 group-hover:bg-rose-500 dark:bg-rose-400/55 dark:group-hover:bg-rose-400"
                }`}
              />
            </div>
            {active && (
              <>
                <div
                  className="pointer-events-none absolute z-[5] rounded-sm bg-rose-500/[0.07] outline-1 -outline-offset-1 outline-rose-400/80 outline-dashed dark:bg-rose-400/10 dark:outline-rose-400/60"
                  style={{
                    left: x0,
                    width: Math.max(2, x1 - x0),
                    top: RULER_H + 1,
                    bottom: SELECTION_INSET,
                  }}
                />
                <div
                  className="pointer-events-none absolute z-[7] h-[3px] rounded-full bg-emerald-500/80 dark:bg-emerald-400/70"
                  style={{
                    left: scale.x(s.keepStart, "after"),
                    width: Math.max(MIN_MARKER_PX / 2, scale.x(s.keepEnd, "before") - scale.x(s.keepStart, "after")),
                    top: RULER_H - 5,
                  }}
                />
              </>
            )}
          </div>
        );
      })}
    </>
  );
}

export default memo(TimelineRetakeMarkers);
