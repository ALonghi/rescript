"use client";

import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { FOCUS_RING } from "../focusRing";

/**
 * Building blocks of the project bundle dialog (ProjectBundleDialog): the
 * buttons, progress and notes shared by the export and import flows, which
 * both live in a ModalDialog. (Their wording lives in lib/bundle/messages.ts.)
 */

/** The dialog's main action (the media export dialog's look). */
export const PRIMARY_BUTTON = `flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-zinc-900 px-4 text-sm font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-zinc-900 motion-safe:active:scale-[0.98] dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 dark:disabled:hover:bg-zinc-100 ${FOCUS_RING}`;

/** A quieter action under the main one. */
export const SECONDARY_BUTTON = `flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium text-zinc-500 transition hover:bg-zinc-100/70 hover:text-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent motion-safe:active:scale-[0.98] dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 ${FOCUS_RING}`;

/** A small inline text action ("Change…"). */
export const LINK_BUTTON = `shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-[12px] font-medium text-zinc-600 underline-offset-2 transition hover:text-zinc-900 hover:underline dark:text-zinc-300 dark:hover:text-zinc-50 ${FOCUS_RING}`;

/** Progress of the running step: determinate with a ratio, a sweep without. */
export function BundleProgress({ label, ratio }: { label: string; ratio: number | null }) {
  const percent = ratio === null ? null : Math.round(Math.min(1, Math.max(0, ratio)) * 100);
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 truncate font-medium text-zinc-700 dark:text-zinc-200">
          {label}
        </span>
        {percent !== null && (
          <span className="shrink-0 tabular-nums text-zinc-400 dark:text-zinc-500">
            {percent}%
          </span>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={percent === null ? undefined : `${percent}%`}
        className="relative h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"
      >
        {percent === null ? (
          <div className="absolute inset-y-0 left-0 w-2/5 rounded-full bg-neutral-500 motion-safe:animate-[bundle-progress-sweep_1.5s_ease-in-out_infinite] motion-reduce:w-full motion-reduce:animate-pulse dark:bg-neutral-400" />
        ) : (
          // Slid rather than resized: transform stays on the compositor.
          <div
            className="h-full w-full rounded-full bg-neutral-500 transition-transform duration-200 ease-linear dark:bg-neutral-400"
            style={{ transform: `translateX(${percent - 100}%)` }}
          />
        )}
      </div>
    </div>
  );
}

const NOTE_TONES = {
  neutral: {
    box: "bg-zinc-50 text-zinc-600 dark:bg-zinc-800/60 dark:text-zinc-300",
    icon: "text-zinc-400 dark:text-zinc-500",
  },
  warning: {
    box: "border border-amber-200/80 bg-amber-50/70 text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/[0.06] dark:text-amber-200",
    icon: "text-amber-600 dark:text-amber-400",
  },
  error: {
    box: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300",
    icon: "text-red-500 dark:text-red-400",
  },
} as const;

/** A short note in the dialog: context, a warning, or what went wrong. */
export function BundleNote({
  tone = "neutral",
  icon: Icon,
  spin = false,
  children,
}: {
  tone?: keyof typeof NOTE_TONES;
  icon?: LucideIcon;
  /** Spin the icon: something is still running. */
  spin?: boolean;
  children: ReactNode;
}) {
  const style = NOTE_TONES[tone];
  return (
    <div
      className={`flex items-start gap-2.5 rounded-lg px-3 py-2.5 text-[12.5px] leading-relaxed transition-opacity duration-200 ease-out starting:opacity-0 ${style.box}`}
    >
      {Icon && (
        <Icon
          size={14}
          aria-hidden
          className={`mt-[3px] shrink-0 ${spin ? "animate-spin" : ""} ${style.icon}`}
        />
      )}
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  );
}

/** A result in the dialog's body: an icon, a title and a line or two. */
export function BundleOutcome({
  icon: Icon,
  tone = "neutral",
  title,
  children,
}: {
  icon: LucideIcon;
  tone?: "neutral" | "error";
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3 transition-opacity duration-200 ease-out starting:opacity-0">
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
          tone === "error"
            ? "bg-red-50 text-red-500 dark:bg-red-950/40 dark:text-red-400"
            : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
        }`}
      >
        <Icon size={17} aria-hidden />
      </span>
      <div className="min-w-0 flex-1 pt-1">
        <p className="text-[14px] font-semibold leading-snug text-zinc-900 dark:text-zinc-50">
          {title}
        </p>
        {children && (
          <div className="mt-1 break-words text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            {children}
          </div>
        )}
      </div>
    </div>
  );
}
