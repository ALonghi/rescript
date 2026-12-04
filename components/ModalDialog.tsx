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
import { X } from "lucide-react";
import { isTopModal, openModal } from "@/lib/modalStack";
import { useI18n } from "./I18nProvider";
import { FOCUS_RING } from "./focusRing";
import { tabStops, tabTarget } from "./modalFocus";

/** A drag carrying files from the OS (not text, links or page elements). */
function isFileDrag(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer.types).includes("Files");
}

const TABBABLE =
  'a[href], button, input:not([type="hidden"]):not([type="file"]), select, textarea, [tabindex]';

/** What Tab can reach inside `root`, in order (see modalFocus.ts). */
function stopsIn(root: HTMLElement): HTMLElement[] {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).map((el) => ({
    el,
    tabIndex: el.tabIndex,
    disabled: el.matches(":disabled"),
    rendered: el.getClientRects().length > 0,
    radio: el instanceof HTMLInputElement && el.type === "radio" ? { name: el.name, checked: el.checked } : undefined,
  }));
  return tabStops(candidates).map((c) => c.el);
}

const SIZE = {
  md: "max-w-md p-5 sm:p-6",
  lg: "max-w-lg p-6",
} as const;

type ModalDialogProps = {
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
  /** Its width (and padding to match). */
  size?: keyof typeof SIZE;
  children: ReactNode;
};

/**
 * The app's modal dialog (the media export dialog, the project bundle
 * flows), with what a modal owes the keyboard and screen readers:
 * - it's a `dialog`, `aria-modal`, named by its title;
 * - focus moves in when it opens and stays in while it's open (Tab wraps,
 *   and focus that lands outside is brought back, as is focus left on the
 *   page once a native panel — Save, Open, a message box — closes, or once
 *   the focused control goes away), and it goes back where it came from on
 *   close, unless something else has taken it by then;
 * - Escape, the close button or a press outside dismisses it; Escape
 *   wherever focus is (the newest dialog's), unless a menu or popover
 *   inside it takes the key first;
 * - files dropped on it never reach the browser, which would open them in
 *   place of the app.
 * The editor's shortcuts, and the desktop menus' edits, stand down while
 * it's open, wherever focus is (lib/keyboard.ts, lib/editMenu.ts).
 */
export default function ModalDialog({
  title,
  subtitle,
  onDismiss,
  dismissible = true,
  busy = false,
  focusKey,
  announcement = "",
  onDropFile,
  size = "md",
  children,
}: ModalDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  /** A press that started on the backdrop (a drag out of the panel mustn't close it). */
  const pressedBackdrop = useRef(false);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  // Where focus was when it opened, taken while rendering: by the time
  // effects run (twice, in development) the panel may have it already.
  const [opener] = useState(() =>
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null
  );

  // How it's dismissed now, for the document's Escape (listened for once).
  const dismissal = useRef({ onDismiss, dismissible });
  useEffect(() => {
    dismissal.current = { onDismiss, dismissible };
  });

  // Keep focus inside while open, and hand it back on close. One effect, so
  // the trap is gone before focus returns to the page.
  useEffect(() => {
    const self = {};
    const close = openModal(self);
    /** Focus left outside the panel (on the page's body, typically) back in: the view's main control, else the panel. */
    const bringBack = () => {
      const panel = panelRef.current;
      if (!panel || !isTopModal(self)) return;
      const active = document.activeElement;
      if (active instanceof Node && active !== document.body && panel.contains(active)) return;
      (panel.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ?? panel).focus({ preventScroll: true });
    };
    const onFocusIn = (event: FocusEvent) => {
      const panel = panelRef.current;
      if (!isTopModal(self)) return;
      if (panel && event.target instanceof Node && !panel.contains(event.target)) {
        panel.focus({ preventScroll: true });
      }
    };
    // Escape wherever focus is. Inside the panel its own handler has it (and
    // stops it); a menu or popover that takes the key first marks it taken.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !isTopModal(self)) return;
      const panel = panelRef.current;
      if (panel && event.target instanceof Node && panel.contains(event.target)) return;
      event.preventDefault();
      if (dismissal.current.dismissible) dismissal.current.onDismiss();
    };
    // Back from a native panel (it took the window's focus; the control that
    // opened it may have been disabled or replaced meanwhile, which leaves
    // focus on the body), now and once the page has settled which element
    // still has it.
    let frame = 0;
    const onWindowFocus = () => {
      bringBack();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(bringBack);
    };
    // The focused control disabled or replaced while the window has focus.
    const watch = new MutationObserver(() => {
      if (document.hasFocus()) bringBack();
    });
    if (panelRef.current) {
      watch.observe(panelRef.current, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "hidden", "inert"] });
    }
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("focus", onWindowFocus);
    return () => {
      watch.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("focus", onWindowFocus);
      close();
      // The panel's gone, so focus is nowhere unless what closed it moved it
      // on (a panel the dialog hands over to): then it stays there.
      const nowhere = !document.activeElement || document.activeElement === document.body;
      if (nowhere && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  // Each view starts with focus on its main control.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const target = panel.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ?? panel;
    target.focus({ preventScroll: true });
  }, [focusKey]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      // A menu or popover in the panel took it, or it ends an IME composition.
      if (event.nativeEvent.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (dismissible) onDismiss();
      return;
    }
    if (event.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const stops = stopsIn(panel);
    const target = tabTarget(stops.length, stops.indexOf(document.activeElement as HTMLElement), event.shiftKey);
    if (target === null) return;
    event.preventDefault();
    if (target !== "stay") stops[target].focus();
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
        className={`scrollbar-thin relative max-h-[calc(100dvh-2rem)] w-full overflow-y-auto overscroll-contain rounded-2xl bg-white shadow-2xl outline-none transition-[opacity,scale,box-shadow] duration-200 ease-out starting:opacity-0 motion-safe:starting:scale-[0.96] dark:bg-zinc-900 dark:shadow-black/50 ${SIZE[size]} ${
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
