"use client";

import { Fragment, memo, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { selectEditClock, selectPlacedInsertions } from "@/lib/editPlan";
import { markerTrack } from "@/lib/markers";
import { useEditorStore } from "@/lib/store";
import type { Marker } from "@/lib/types";
import { useI18n } from "../I18nProvider";
import { RULER_H, type TrackScale } from "./geometry";

/** Widest a marker's name runs along the ruler before it's cut short. */
const NAME_MAX_PX = 168;

/**
 * The edit's markers, on the ruler where they play: a pin and the name,
 * running up to the next marker. A press selects one (and the playhead goes
 * there), a drag moves it, a double-click or Return names it in place; the
 * selected one draws a line down through the track. Each is a stop for Tab,
 * which selects it.
 */
function TimelineMarkers({
  scale,
  scrollLeft,
  width,
  onMarkerDown,
}: {
  scale: TrackScale;
  scrollLeft: number;
  width: number;
  onMarkerDown: (e: ReactPointerEvent, id: number) => void;
}) {
  const { t } = useI18n();
  const markers = useEditorStore((s) => s.markers);
  const selectedId = useEditorStore((s) => s.selectedMarkerId);
  const editingId = useEditorStore((s) => s.editingMarkerId);
  const placed = useEditorStore(selectPlacedInsertions);
  const edit = useEditorStore(selectEditClock);
  const onRuler = useMemo(
    () =>
      markers
        .map((m) => ({ m, x: markerTrack(m, placed, scale.clock, edit) * scale.pps }))
        .sort((a, b) => a.x - b.x || a.m.id - b.m.id),
    [markers, placed, edit, scale]
  );
  return (
    <>
      {onRuler.map(({ m, x }, i) => {
        if (x < scrollLeft - NAME_MAX_PX - 8 || x > scrollLeft + width + 8) return null;
        const room = Math.max(0, Math.min(NAME_MAX_PX, (onRuler[i + 1]?.x ?? Infinity) - x - 4));
        const selected = m.id === selectedId;
        return (
          <Fragment key={m.id}>
            {selected && (
              <div
                aria-hidden
                className="pointer-events-none absolute top-0 bottom-0 z-[11] w-px bg-amber-500/80 dark:bg-amber-400/80"
                style={{ left: x }}
              />
            )}
            <div
              data-tl-interactive
              data-marker={m.id}
              role="button"
              tabIndex={0}
              aria-label={m.name || t("timeline.marker")}
              aria-pressed={selected}
              title={m.name || undefined}
              onPointerDown={(e) => onMarkerDown(e, m.id)}
              onDoubleClick={() => useEditorStore.getState().editMarkerName(m.id)}
              // From the keyboard: Tab reaches it (and selects it), Return names it; ⌫ and ⇧F10 act on the selection.
              onFocus={() => {
                if (useEditorStore.getState().selectedMarkerId !== m.id) useEditorStore.getState().selectMarker(m.id);
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || editingId === m.id) return;
                e.preventDefault();
                e.stopPropagation();
                useEditorStore.getState().editMarkerName(m.id);
              }}
              className="group absolute top-0 z-[14] flex cursor-grab items-center rounded-sm touch-none outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-1 active:cursor-grabbing dark:focus-visible:ring-offset-zinc-900"
              style={{ left: x, height: RULER_H }}
            >
              <span
                className={`h-full w-0.5 rounded-full transition-colors duration-150 ${
                  selected ? "bg-amber-500 dark:bg-amber-400" : "bg-amber-400 group-hover:bg-amber-500 dark:bg-amber-500/90"
                }`}
              />
              {editingId === m.id ? (
                <MarkerNameField marker={m} label={t("timeline.markerName")} />
              ) : (
                <span
                  className={`flex h-[14px] min-w-[7px] items-center overflow-hidden rounded-r-[4px] text-[10px] font-medium leading-none transition-colors duration-150 ${
                    m.name ? "px-1" : ""
                  } ${
                    selected
                      ? "bg-amber-400 text-amber-950 dark:bg-amber-400 dark:text-amber-950"
                      : "bg-amber-100 text-amber-800 group-hover:bg-amber-200 dark:bg-amber-900/70 dark:text-amber-200 dark:group-hover:bg-amber-800/80"
                  }`}
                  style={{ maxWidth: Math.max(7, room) }}
                >
                  <span className="truncate">{m.name}</span>
                </span>
              )}
            </div>
          </Fragment>
        );
      })}
    </>
  );
}

/** A marker's name, typed in place: Return or leaving keeps it, Esc leaves it as it was. */
function MarkerNameField({ marker, label }: { marker: Marker; label: string }) {
  const [value, setValue] = useState(marker.name);
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const s = useEditorStore.getState();
    if (save) s.renameMarker(marker.id, value);
    s.editMarkerName(null);
  };
  return (
    <input
      autoFocus
      value={value}
      aria-label={label}
      placeholder={label}
      size={Math.max(10, value.length + 1)}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
      onPointerDown={(e) => e.stopPropagation()}
      className="ml-px h-[15px] rounded-r-[4px] bg-white px-1 text-[10px] font-medium text-zinc-900 shadow-sm outline-none ring-1 ring-amber-400 placeholder:text-zinc-400 dark:bg-zinc-900 dark:text-zinc-50 dark:ring-amber-500"
    />
  );
}

export default memo(TimelineMarkers);
