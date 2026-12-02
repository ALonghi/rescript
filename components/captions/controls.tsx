"use client";

import {
  useId,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Plus } from "lucide-react";
import type { HexColor } from "@/lib/captionStyle";
import type { MessageKey } from "@/lib/i18n";
import { useI18n } from "../I18nProvider";

/**
 * Small form controls for the caption panel, in the app's visual language
 * (the zinc segmented trays of the Export dialog and Settings menu).
 */

export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500";

/** The 11px caption-style label used above option groups across the app. */
export function FieldLabel({
  id,
  children,
  aside,
}: {
  id?: string;
  children: ReactNode;
  /** Something small on the right of the label row (a value, a toggle). */
  aside?: ReactNode;
}) {
  return (
    <div className="mb-1.5 flex min-h-5 items-center gap-2">
      <p id={id} className="min-w-0 truncate text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
        {children}
      </p>
      {aside && <div className="ml-auto flex shrink-0 items-center">{aside}</div>}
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
  columns,
  className = "",
  optionClassName = "h-8",
}: {
  label?: string;
  labelledBy?: string;
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  columns?: number;
  className?: string;
  optionClassName?: string;
}) {
  const roving = useRovingRadios(
    options.map((o) => o.value),
    value,
    onChange
  );
  const cols = Math.min(columns ?? options.length, options.length);
  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-labelledby={labelledBy}
      onKeyDown={roving.onKeyDown}
      className={`grid gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800 ${className}`}
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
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
                ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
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

/** A labelled slider with its value read out on the right. */
export function RangeField({
  label,
  value,
  min,
  max,
  step,
  display,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** The value as shown (and spoken). */
  display: string;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <div className="flex items-center gap-3">
      <label
        htmlFor={id}
        className="w-[4.5rem] shrink-0 truncate text-[12px] text-zinc-600 dark:text-zinc-300"
      >
        {label}
      </label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={display}
        onChange={(e) => onChange(Number(e.target.value))}
        className="caption-range min-w-0 flex-1"
        style={{ "--fill": `${fill}%` } as CSSProperties}
      />
      <output
        htmlFor={id}
        className="w-10 shrink-0 text-right font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400"
      >
        {display}
      </output>
    </div>
  );
}

/** The colour choices every colour field offers, plus a custom picker. */
const PALETTE: { value: HexColor; name: MessageKey }[] = [
  { value: "#ffffff", name: "captions.color.white" },
  { value: "#000000", name: "captions.color.black" },
  { value: "#ffe14d", name: "captions.color.yellow" },
  { value: "#4ade80", name: "captions.color.green" },
  { value: "#7dd3fc", name: "captions.color.blue" },
  { value: "#f472b6", name: "captions.color.pink" },
  { value: "#a78bfa", name: "captions.color.violet" },
  { value: "#fb923c", name: "captions.color.orange" },
];

const SWATCH =
  "relative flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full transition-[scale,box-shadow] duration-150 ease-out motion-safe:active:scale-90 pointer-coarse:h-7 pointer-coarse:w-7";
const SWATCH_SELECTED =
  "ring-2 ring-indigo-500 ring-offset-2 ring-offset-white dark:ring-indigo-400 dark:ring-offset-zinc-900";

/** A row of colour swatches (one radio group) and a custom colour picker. */
export function ColorField({
  label,
  value,
  onChange,
}: {
  /** Accessible name of the field ("Text color"). */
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
    <div className="flex items-center gap-1.5 pointer-coarse:gap-1">
      <div
        role="radiogroup"
        aria-label={label}
        onKeyDown={roving.onKeyDown}
        className="flex items-center gap-1.5 pointer-coarse:gap-1"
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
              className={`${SWATCH} ${FOCUS_RING} border border-black/15 dark:border-white/20 ${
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
            ? "conic-gradient(from 90deg, #f87171, #facc15, #4ade80, #38bdf8, #a78bfa, #f472b6, #f87171)"
            : value,
        }}
        title={t("captions.color.custom")}
      >
        {inPalette ? (
          <Plus size={12} strokeWidth={3} aria-hidden className="text-white drop-shadow-[0_1px_1px_rgb(0_0_0/0.5)]" />
        ) : (
          <span aria-hidden className="absolute inset-0 rounded-full border border-black/15 dark:border-white/20" />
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
