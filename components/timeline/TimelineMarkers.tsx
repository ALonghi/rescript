"use client";

import { Fragment, memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { selectEditClock, selectPlacedInsertions } from "@/lib/editPlan";
import { markerTrack } from "@/lib/markers";
import { useEditorStore } from "@/lib/store";
import type { Marker } from "@/lib/types";
import { useI18n } from "../I18nProvider";
import { RULER_H, type TrackScale } from "./geometry";

/** Widest a marker's name runs along the ruler before it's cut short. */
const NAME_MAX_PX = 168;
/** The pin's width: the name (and its field) starts past it. */
const PIN_PX = 2;

/**
 * The edit's markers, on the ruler where they play: a pin and the name,
 * running up to the next marker. A press selects one (and the playhead goes
 * there), a drag moves it, a double-click or Return names it in place; the
 * selected one draws a line down through the track. Each is a stop for Tab,
 * which selects it and scrolls it into view: all of them are drawn, in view
 * or not, so Tab reaches every one and the focused one never goes away under
 * the keyboard. Naming one brings it into view too.
 */
function TimelineMarkers({
  scale,
  onMarkerDown,
  onReveal,
}: {
  scale: TrackScale;
  onMarkerDown: (e: ReactPointerEvent, id: number) => void;
  /** Scroll track second `u` into view. */
  onReveal: (u: number) => void;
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
        .map((m) => {
          const u = markerTrack(m, placed, scale.clock, edit);
          return { m, u, x: u * scale.pps };
        })
        .sort((a, b) => a.x - b.x || a.m.id - b.m.id),
    [markers, placed, edit, scale]
  );
  /** Each marker's button, to give focus back to once its name is typed. */
  const buttons = useRef(new Map<number, HTMLElement>());
  return (
    <>
      {onRuler.map(({ m, u, x }, i) => {
        const room = Math.max(0, Math.min(NAME_MAX_PX, (onRuler[i + 1]?.x ?? Infinity) - x - 4));
        const selected = m.id === selectedId;
        const editing = m.id === editingId;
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
              ref={(el) => {
                if (el) buttons.current.set(m.id, el);
                else buttons.current.delete(m.id);
              }}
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
              onFocus={(e) => {
                if (useEditorStore.getState().selectedMarkerId !== m.id) useEditorStore.getState().selectMarker(m.id);
                // A pointer pressed it where it shows; Tab may have come to it off screen.
                if (e.currentTarget.matches(":focus-visible")) onReveal(u);
              }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || editing) return;
                e.preventDefault();
                e.stopPropagation();
                useEditorStore.getState().editMarkerName(m.id);
              }}
              className="group absolute top-0 z-[14] flex cursor-grab items-center rounded-sm touch-none outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-1 active:cursor-grabbing dark:focus-visible:ring-offset-zinc-900"
              style={{ left: x, height: RULER_H }}
            >
              <span
                className={`h-full rounded-full transition-colors duration-150 ${
                  selected ? "bg-amber-500 dark:bg-amber-400" : "bg-amber-400 group-hover:bg-amber-500 dark:bg-amber-500/90"
                }`}
                style={{ width: PIN_PX }}
              />
              {!editing && (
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
            {/* Beside the marker's button, not in it: a button's contents aren't controls. */}
            {editing && (
              <MarkerNameField
                marker={m}
                label={t("timeline.markerName")}
                left={x + PIN_PX}
                onShown={() => onReveal(u)}
                onDone={() => buttons.current.get(m.id)?.focus({ preventScroll: true })}
              />
            )}
          </Fragment>
        );
      })}
    </>
  );
}

/**
 * A marker's name, typed in place: Return or leaving keeps it, Esc leaves it
 * as it was. Return and Esc give focus back to the marker (`onDone`);
 * leaving by a click elsewhere leaves it there.
 */
function MarkerNameField({
  marker,
  label,
  left,
  onShown,
  onDone,
}: {
  marker: Marker;
  label: string;
  /** Track x (px) where the field starts. */
  left: number;
  /** It has just appeared: bring the marker into view (it focuses itself after). */
  onShown: () => void;
  onDone: () => void;
}) {
  const [value, setValue] = useState(marker.name);
  const done = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const shown = useRef(onShown);
  useEffect(() => {
    shown.current();
    input.current?.focus({ preventScroll: true });
  }, []);
  const finish = (save: boolean, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    const s = useEditorStore.getState();
    if (save) s.renameMarker(marker.id, value);
    s.editMarkerName(null);
    // Before the field goes, so focus never drops to the page.
    if (refocus) onDone();
  };
  return (
    <div className="absolute top-0 z-[15] flex items-center" style={{ left, height: RULER_H }}>
      <input
        ref={input}
        data-tl-interactive
        value={value}
        aria-label={label}
        placeholder={label}
        size={Math.max(10, value.length + 1)}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            finish(true, true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            finish(false, true);
          }
        }}
        onBlur={() => finish(true, false)}
        onPointerDown={(e) => e.stopPropagation()}
        className="ml-px h-[15px] rounded-r-[4px] bg-white px-1 text-[10px] font-medium text-zinc-900 shadow-sm outline-none ring-1 ring-amber-400 placeholder:text-zinc-400 dark:bg-zinc-900 dark:text-zinc-50 dark:ring-amber-500"
      />
    </div>
  );
}

export default memo(TimelineMarkers);
