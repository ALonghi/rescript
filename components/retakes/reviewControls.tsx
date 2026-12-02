"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { X } from "lucide-react";
import { useI18n } from "../I18nProvider";

/** The review panel's buttons share one look for focus, press and hover. */
export const FOCUS_RING =
  "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-400 dark:focus-visible:outline-zinc-500";
export const PRESS =
  "transition-[background-color,color,box-shadow,scale] duration-150 ease-out motion-safe:active:scale-[0.97]";

const VARIANTS = {
  primary:
    "h-8 rounded-full px-3 text-[13px] bg-zinc-900 text-white hover:bg-zinc-700 pointer-coarse:h-10 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200",
  secondary:
    "h-8 rounded-full px-3 text-[13px] text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 pointer-coarse:h-10 dark:text-zinc-300 dark:hover:bg-zinc-700 dark:hover:text-zinc-50",
  /** Small text action for the panel's footer. */
  quiet:
    "h-7 rounded-lg px-1.5 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 pointer-coarse:h-9 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-100",
} as const;

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { children: ReactNode };

export function ReviewButton({
  variant,
  className = "",
  children,
  ...rest
}: ButtonProps & { variant: keyof typeof VARIANTS }) {
  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 font-medium whitespace-nowrap ${PRESS} ${FOCUS_RING} ${VARIANTS[variant]} ${className}`}
    >
      {children}
    </button>
  );
}

/**
 * Square icon button; `shortcut` joins the label in the tooltip. Unavailable
 * buttons use `aria-disabled` rather than `disabled`, so they keep focus.
 */
export function IconButton({
  label,
  shortcut,
  children,
  ...rest
}: ButtonProps & { label: string; shortcut?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
      {...rest}
      className={`flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 aria-disabled:cursor-default aria-disabled:opacity-35 aria-disabled:hover:bg-transparent aria-disabled:hover:text-zinc-400 pointer-coarse:size-9 dark:text-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-zinc-200 dark:aria-disabled:hover:text-zinc-500 ${PRESS} aria-disabled:active:scale-100 ${FOCUS_RING}`}
    >
      {children}
    </button>
  );
}

export function CloseButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <IconButton
      label={t("common.close")}
      shortcut="Esc"
      aria-keyshortcuts="Escape"
      onClick={onClick}
    >
      <X size={14} aria-hidden />
    </IconButton>
  );
}

/** A key hint inside a button. Noise on touch screens and narrow panels. */
export function Kbd({ children, inverted = false }: { children: ReactNode; inverted?: boolean }) {
  return (
    <kbd
      aria-hidden
      className={`hidden rounded px-1 py-px font-sans text-[10px] leading-none font-normal sm:pointer-fine:inline-block ${
        inverted
          ? "bg-white/15 text-white/75 dark:bg-zinc-900/10 dark:text-zinc-500"
          : "bg-zinc-200/70 text-zinc-500 dark:bg-zinc-700 dark:text-zinc-400"
      }`}
    >
      {children}
    </kbd>
  );
}
