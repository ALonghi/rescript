"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { X, type LucideIcon } from "lucide-react";
import type { Translate } from "@/lib/i18n";
import { isBundleError, type BundlePhase } from "@/lib/projectBundle";
import { useI18n } from "./I18nProvider";

/**
 * Building blocks of the project bundle dialog (ProjectBundleDialog): the
 * modal shell, progress, notes and the error / phase wording shared by the
 * export and import flows.
 */

/** Keyboard focus ring, as in the project library. */
export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 dark:focus-visible:outline-zinc-400";

/** The dialog's main action (the media export dialog's look). */
export const PRIMARY_BUTTON = `flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-zinc-900 px-4 text-sm font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-zinc-900 motion-safe:active:scale-[0.98] dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 dark:disabled:hover:bg-zinc-100 ${FOCUS_RING}`;

/** A quieter action under the main one. */
export const SECONDARY_BUTTON = `flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium text-zinc-500 transition hover:bg-zinc-100/70 hover:text-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent motion-safe:active:scale-[0.98] dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 ${FOCUS_RING}`;

/** A small inline text action ("Change…"). */
export const LINK_BUTTON = `shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-[12px] font-medium text-zinc-600 underline-offset-2 transition hover:text-zinc-900 hover:underline dark:text-zinc-300 dark:hover:text-zinc-50 ${FOCUS_RING}`;

/** What went wrong, for people: `bundle.error.<code>`, or a generic line. */
export function bundleErrorMessage(err: unknown, t: Translate): string {
  return isBundleError(err) ? t(`bundle.error.${err.code}`) : t("bundle.error.failed");
}

/**
 * Log a failed export / import: a warning for the conditions the dialog
 * explains (not a bundle, disk full, …), an error for anything unexpected.
 */
export function logBundleError(what: string, err: unknown): void {
  if (isBundleError(err) && err.code !== "failed") console.warn(what, err);
  else console.error(what, err);
}

/**
 * The current step of an export or import, as a short label. On desktop the
 * export's "preparing" step is the native Save dialog.
 */
export function bundlePhaseLabel(
  phase: BundlePhase,
  t: Translate,
  { saveDialog = false }: { saveDialog?: boolean } = {}
): string {
  switch (phase) {
    case "preparing":
      return t(saveDialog ? "bundle.phaseChoosing" : "bundle.phasePreparing");
    case "writing":
      return t("bundle.phaseWriting");
    case "finishing":
      return t("bundle.phaseFinishing");
    case "reading":
      return t("bundle.phaseReading");
    case "verifying":
      return t("bundle.phaseVerifying");
    case "saving":
      return t("bundle.phaseSaving");
  }
}

/** A drag carrying files from the OS (not text, links or page elements). */
function isFileDrag(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer.types).includes("Files");
}

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]):not([type="file"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** What Tab can reach inside `root`, in order — a radio group by its checked radio. */
function tabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => {
    if (el.tabIndex < 0 || el.getClientRects().length === 0) return false;
    if (el instanceof HTMLInputElement && el.type === "radio" && !el.checked && el.name) {
      const group = root.querySelectorAll<HTMLInputElement>(
        `input[type="radio"][name="${CSS.escape(el.name)}"]`
      );
      return !Array.from(group).some((radio) => radio.checked);
    }
    return true;
  });
}

type BundleDialogProps = {
  title: string;
  /** One muted line under the title (the project or file name). */
  subtitle?: ReactNode;
  /** Escape, the close button, or a click outside (unless `busy`). */
  onDismiss: () => void;
  /** False while nothing may interrupt: the close button is disabled and Escape is ignored. */
  dismissible?: boolean;
  /** Work in progress: a click outside doesn't dismiss (Escape and the close button still ask). */
  busy?: boolean;
  /**
   * Identifies the view on screen. Whenever it changes, focus moves to the
   * view's `[data-autofocus]` control, or to the dialog itself.
   */
  focusKey: string;
  /** Read out politely when it changes: the current step, a result, an error. */
  announcement?: string;
  /** Takes a file dropped on the dialog; without it, drops are refused. */
  onDropFile?: (file: File) => void;
  children: ReactNode;
};

/**
 * The modal both bundle flows live in: the media export dialog's chrome, with
 * what a modal owes the keyboard — focus moves in, stays in (Tab wraps), and
 * goes back where it came from on close; Escape dismisses. Files dropped on it
 * never reach the browser (which would open them in place of the app).
 */
export function BundleDialog({
  title,
  subtitle,
  onDismiss,
  dismissible = true,
  busy = false,
  focusKey,
  announcement = "",
  onDropFile,
  children,
}: BundleDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  /** A press that started on the backdrop (a drag out of the panel mustn't close it). */
  const pressedBackdrop = useRef(false);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);

  // Keep focus inside while open, and hand it back on close. One effect, so
  // the trap is gone before focus returns to the page.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onFocusIn = (event: FocusEvent) => {
      const panel = panelRef.current;
      if (panel && event.target instanceof Node && !panel.contains(event.target)) {
        panel.focus({ preventScroll: true });
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  // Each view starts with focus on its main control.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const target =
      panel.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ?? panel;
    target.focus({ preventScroll: true });
  }, [focusKey]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (dismissible) onDismiss();
      return;
    }
    if (event.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const items = tabbables(panel);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // app-no-drag: the backdrop covers the draggable top bar, so it needs to take
  // clicks rather than letting them move the window.
  return (
    <div
      className="app-no-drag fixed inset-0 z-[60] flex items-center justify-center bg-zinc-900/40 p-4 backdrop-blur-sm transition-opacity duration-200 ease-out starting:opacity-0 dark:bg-black/60"
      onPointerDown={(event) => {
        pressedBackdrop.current = event.target === event.currentTarget;
        // Keep focus in the dialog rather than dropping it on <body>.
        if (pressedBackdrop.current) event.preventDefault();
      }}
      onClick={(event) => {
        const outside = pressedBackdrop.current && event.target === event.currentTarget;
        pressedBackdrop.current = false;
        if (outside && dismissible && !busy) onDismiss();
      }}
      onDragEnter={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        dragDepth.current += 1;
        if (onDropFile) setDragging(true);
      }}
      onDragOver={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = onDropFile ? "copy" : "none";
      }}
      onDragLeave={(event) => {
        if (!isFileDrag(event)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        const file = event.dataTransfer.files[0];
        if (file && onDropFile) onDropFile(file);
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={`scrollbar-thin relative max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto overscroll-contain rounded-2xl bg-white p-5 shadow-2xl outline-none transition-[opacity,scale,box-shadow] duration-200 ease-out starting:opacity-0 motion-safe:starting:scale-[0.96] sm:p-6 dark:bg-zinc-900 dark:shadow-black/50 ${
          dragging ? "ring-2 ring-zinc-400 dark:ring-zinc-500" : ""
        }`}
      >
        <div className="mb-4 flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2
              id={titleId}
              className="text-lg font-semibold leading-snug text-zinc-900 dark:text-zinc-50"
            >
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 truncate text-[13px] text-zinc-500 dark:text-zinc-400">
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onDismiss}
            disabled={!dismissible}
            aria-label={t("common.close")}
            title={t("common.close")}
            className={`-mr-1.5 -mt-0.5 flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:hover:bg-zinc-800 dark:hover:text-zinc-200 ${FOCUS_RING}`}
          >
            <X size={16} aria-hidden />
          </button>
        </div>
        {children}
        <p className="sr-only" role="status" aria-live="polite">
          {announcement}
        </p>
      </div>
    </div>
  );
}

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
