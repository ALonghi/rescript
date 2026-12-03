"use client";

import {
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Minus, Plus } from "lucide-react";
import type { HexColor } from "@/lib/captionStyle";
import type { MessageKey } from "@/lib/i18n";
import { useI18n } from "../I18nProvider";

/**
 * Small form controls for the caption and audio panels (and the Tools menu),
 * in the app's visual language (the zinc segmented trays of the Export
 * dialog and Settings menu).
 */

export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500";

/** Grows a section open to its own height (0fr → 1fr); inert while closed. */
export function Collapsible({
  id,
  open,
  children,
}: {
  id?: string;
  open: boolean;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      inert={!open}
      className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
        open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
      }`}
    >
      {/* Padding inside the clip keeps focus rings visible. */}
      <div className="-mx-1 min-h-0 overflow-hidden px-1">{children}</div>
    </div>
  );
}

/** One labelled row of settings: the name on the left, its controls on the right. */
export function Row({
  label,
  labelId,
  children,
}: {
  label: string;
  /** Set when the controls take their name from the label. */
  labelId?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-9 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-3 pointer-coarse:min-h-11">
      <span id={labelId} className="truncate text-[12px] text-zinc-500 dark:text-zinc-400">
        {label}
      </span>
      <div className="flex min-w-0 items-center gap-3">{children}</div>
    </div>
  );
}

/**
 * Arrow-key handling for a radio group with a roving tab stop: ←/↑ and →/↓
 * step (wrapping), Home / End jump. Selecting follows focus, as radios do.
 */
export function useRovingRadios<T>(
  values: readonly T[],
  value: T | null,
  onChange: (value: T) => void
) {
  const refs = useRef<(HTMLElement | null)[]>([]);
  const index = value === null ? -1 : values.indexOf(value);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    const n = values.length;
    let next: number;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (Math.max(index, -1) + 1) % n;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = index <= 0 ? n - 1 : index - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = n - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    onChange(values[next]);
    refs.current[next]?.focus();
  };
  return {
    onKeyDown,
    /** Props for option `i`: its ref and whether it's the group's tab stop. */
    item: (i: number) => ({
      ref: (el: HTMLElement | null) => {
        refs.current[i] = el;
      },
      tabIndex: i === index || (index < 0 && i === 0) ? 0 : -1,
    }),
  };
}

export interface SegmentedOption<T> {
  value: T;
  label: ReactNode;
  /** Accessible name when `label` is an icon or abbreviation. */
  ariaLabel?: string;
  title?: string;
}

/** A segmented choice (one radio group) in a zinc tray. */
export function Segmented<T extends string | number>({
  label,
  labelledBy,
  value,
  options,
  onChange,
  className = "",
  optionClassName = "h-7",
}: {
  label?: string;
  labelledBy?: string;
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  className?: string;
  optionClassName?: string;
}) {
  const roving = useRovingRadios(
    options.map((o) => o.value),
    value,
    onChange
  );
  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-labelledby={labelledBy}
      onKeyDown={roving.onKeyDown}
      className={`grid gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800 ${className}`}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((opt, i) => {
        const selected = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={opt.ariaLabel}
            title={opt.title ?? opt.ariaLabel}
            {...roving.item(i)}
            onClick={() => onChange(opt.value)}
            className={`flex min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-md px-1.5 text-xs font-medium transition-[background-color,color,box-shadow] duration-150 ease-out pointer-coarse:min-h-10 ${FOCUS_RING} ${optionClassName} ${
              selected
                ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-600 dark:text-zinc-50"
                : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** An on/off switch (a button, so Enter toggles it inside the panel too). */
export function Switch({
  checked,
  onChange,
  label,
  labelledBy,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  labelledBy?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-200 ease-out disabled:cursor-not-allowed disabled:opacity-40 ${FOCUS_RING} ${
        checked ? "bg-indigo-600 dark:bg-indigo-500" : "bg-zinc-300 dark:bg-zinc-600"
      }`}
    >
      <span
        aria-hidden
        className={`h-4 w-4 rounded-full bg-white shadow-sm shadow-black/20 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
          checked ? "translate-x-4" : "translate-x-0"
        }`}
      />
    </button>
  );
}

/** A slider: a thin track filled up to a round thumb, with optional marks at its ends. */
export function Slider({
  label,
  value,
  min,
  max,
  step,
  valueText,
  onChange,
  start,
  end,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** The value as a screen reader says it. */
  valueText: string;
  onChange: (value: number) => void;
  /** Small marks at either end of the track (decorative). */
  start?: ReactNode;
  end?: ReactNode;
}) {
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 text-zinc-400 dark:text-zinc-500">
      {start}
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={valueText}
        onChange={(e) => onChange(Number(e.target.value))}
        className="caption-range min-w-0 flex-1"
        style={{ "--fill": `${fill}%` } as CSSProperties}
      />
      {end}
    </span>
  );
}

const STEPPER_BUTTON =
  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-[background-color,color,scale] duration-150 ease-out hover:bg-white hover:text-zinc-900 motion-safe:active:scale-90 disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent pointer-coarse:size-9 dark:text-zinc-400 dark:hover:bg-zinc-600 dark:hover:text-zinc-50";

/**
 * A number nudged a step at a time: − and + for the pointer, and the value
 * itself a spinbutton for the keyboard (arrows step, Page keys step five,
 * Home / End jump to the ends). Values land on the step grid, within
 * `min`–`max`.
 */
export function Stepper({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** The value as shown and spoken ("0.5s"). */
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  const set = (next: number) => {
    const snapped = Number((Math.round(next / step) * step).toFixed(6));
    const clamped = Math.min(max, Math.max(min, snapped));
    if (clamped !== value) onChange(clamped);
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    const delta: Record<string, number> = {
      ArrowUp: step,
      ArrowRight: step,
      ArrowDown: -step,
      ArrowLeft: -step,
      PageUp: 5 * step,
      PageDown: -5 * step,
    };
    if (e.key in delta) set(value + delta[e.key]);
    else if (e.key === "Home") set(min);
    else if (e.key === "End") set(max);
    else return;
    e.preventDefault();
  };
  const text = format(value);
  return (
    <span className="flex shrink-0 items-center rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800">
      {/* The spinbutton is the keyboard's way in; these are for the pointer. */}
      <button type="button" tabIndex={-1} aria-hidden disabled={value <= min} onClick={() => set(value - step)} className={STEPPER_BUTTON}>
        <Minus size={12} strokeWidth={2.25} />
      </button>
      <span
        role="spinbutton"
        tabIndex={0}
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={text}
        onKeyDown={onKeyDown}
        className={`min-w-11 rounded-md px-1 text-center text-[12px] font-medium tabular-nums text-zinc-900 dark:text-zinc-50 ${FOCUS_RING}`}
      >
        {text}
      </span>
      <button type="button" tabIndex={-1} aria-hidden disabled={value >= max} onClick={() => set(value + step)} className={STEPPER_BUTTON}>
        <Plus size={12} strokeWidth={2.25} />
      </button>
    </span>
  );
}

/** The colours every palette offers (Apple's system hues), then a custom picker. */
const PALETTE: { value: HexColor; name: MessageKey }[] = [
  { value: "#ffffff", name: "captions.color.white" },
  { value: "#000000", name: "captions.color.black" },
  { value: "#ffd60a", name: "captions.color.yellow" },
  { value: "#ff9f0a", name: "captions.color.orange" },
  { value: "#ff375f", name: "captions.color.pink" },
  { value: "#bf5af2", name: "captions.color.violet" },
  { value: "#64d2ff", name: "captions.color.blue" },
  { value: "#30d158", name: "captions.color.green" },
];

const SWATCH =
  "relative flex h-[22px] w-[22px] shrink-0 cursor-pointer items-center justify-center rounded-full transition-[scale,box-shadow] duration-150 ease-out motion-safe:active:scale-90 pointer-coarse:h-8 pointer-coarse:w-8";
const SWATCH_SELECTED =
  "ring-2 ring-indigo-500 ring-offset-2 ring-offset-white dark:ring-indigo-400 dark:ring-offset-zinc-900";

/**
 * A small round button wearing a colour; it opens that colour's
 * {@link ColorPalette} under its row.
 */
export function ColorWell({
  label,
  value,
  expanded,
  controls,
  disabled,
  onToggle,
}: {
  label: string;
  value: HexColor;
  expanded: boolean;
  /** The palette's id. */
  controls: string;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      aria-controls={controls}
      disabled={disabled}
      onClick={onToggle}
      className={`h-[22px] w-[22px] shrink-0 cursor-pointer rounded-full transition-[scale,box-shadow,opacity] duration-150 ease-out motion-safe:active:scale-90 disabled:cursor-not-allowed disabled:opacity-30 pointer-coarse:h-8 pointer-coarse:w-8 ${FOCUS_RING} ${
        expanded ? SWATCH_SELECTED : "shadow-[inset_0_0_0_1px_rgb(0_0_0/0.14)] dark:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.2)]"
      }`}
      style={{ backgroundColor: value }}
    />
  );
}

/** A colour's choices: the palette (one radio group) and a custom colour picker. */
export function ColorPalette({
  label,
  value,
  onChange,
}: {
  /** Accessible name of the colour ("Text color"). */
  label: string;
  value: HexColor;
  onChange: (value: HexColor) => void;
}) {
  const { t } = useI18n();
  const current = value.toLowerCase();
  const inPalette = PALETTE.some((c) => c.value === current);
  const roving = useRovingRadios(
    PALETTE.map((c) => c.value),
    inPalette ? current : null,
    onChange
  );
  return (
    <div className="flex flex-wrap items-center gap-1.5 py-2">
      <div
        role="radiogroup"
        aria-label={label}
        onKeyDown={roving.onKeyDown}
        className="flex flex-wrap items-center gap-1.5"
      >
        {PALETTE.map((c, i) => {
          const selected = c.value === current;
          return (
            <button
              key={c.value}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={t(c.name)}
              title={t(c.name)}
              {...roving.item(i)}
              onClick={() => onChange(c.value)}
              className={`${SWATCH} ${FOCUS_RING} shadow-[inset_0_0_0_1px_rgb(0_0_0/0.14)] dark:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.2)] ${
                selected ? SWATCH_SELECTED : ""
              }`}
              style={{ backgroundColor: c.value }}
            />
          );
        })}
      </div>
      {/* The native picker, under a swatch that wears the custom colour once
          one is picked (and a colour wheel until then). */}
      <span
        className={`${SWATCH} has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-indigo-500 ${
          inPalette ? "" : SWATCH_SELECTED
        }`}
        style={{
          background: inPalette
            ? "conic-gradient(from 90deg, #ff453a, #ffd60a, #30d158, #64d2ff, #bf5af2, #ff375f, #ff453a)"
            : value,
        }}
        title={t("captions.color.custom")}
      >
        {inPalette && (
          <Plus size={12} strokeWidth={3} aria-hidden className="text-white drop-shadow-[0_1px_1px_rgb(0_0_0/0.5)]" />
        )}
        <input
          type="color"
          value={current}
          aria-label={`${label}: ${t("captions.color.custom")}`}
          onChange={(e) => onChange(e.target.value)}
          className="absolute inset-0 h-full w-full cursor-pointer rounded-full opacity-0"
        />
      </span>
    </div>
  );
}
