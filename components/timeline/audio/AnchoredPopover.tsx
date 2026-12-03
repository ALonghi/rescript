"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { autoUpdate, flip, FloatingPortal, offset, shift, size, useFloating, type Placement } from "@floating-ui/react";

/** Tabbable controls in the panel. */
const TABBABLE = 'button:not([disabled]), input:not([disabled]), [tabindex="0"]';

export const POPOVER_FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500";

/** For controls inside something that clips (a scrolling list, a rounded group): the ring goes inside. */
export const INSET_FOCUS =
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-500";

/** The popovers' rounded action buttons (colours added per use). */
export const PILL_BUTTON = `flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-[background-color,color,scale] duration-150 ease-out motion-safe:active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-10 ${POPOVER_FOCUS}`;

/**
 * A panel hanging off a timeline mark or toolbar control, portaled out of
 * the timeline so it isn't clipped:
 * - it follows its anchor, found through `findAnchor` each time it's placed
 *   (a mark re-renders under a new key as an edit replaces its region), and
 *   stays put if the anchor scrolls out of view;
 * - it's never taller than the room on its side of the anchor, and scrolls
 *   if it needs more;
 * - opening moves focus to `focusSelector` (else the first control);
 * - Escape, a press outside it, or tabbing off either end closes it, and
 *   Escape and Tab hand focus back to the anchor (else to the element that
 *   opened it, else to `fallbackFocus`, should both be gone).
 * It's a `dialog` that keeps Space for its own buttons (`data-own-space`):
 * transport keys still work over it, edits behind it don't. Presses and
 * moves inside it stay there: React carries them through the portal to the
 * timeline it was opened from, which would seek, select and hover under
 * them. (Releases go on, for the gestures that end on them.)
 */
export default function AnchoredPopover({
  label,
  findAnchor,
  opener,
  fallbackFocus,
  onClose,
  placement = "top",
  focusSelector,
  className = "w-72",
  children,
}: {
  label: string;
  findAnchor: () => HTMLElement | null;
  /** The element that opened it, should the anchor be gone. */
  opener: HTMLElement | null;
  /** Where focus goes back to when the anchor and the opener are both gone. */
  fallbackFocus?: () => HTMLElement | null;
  onClose: () => void;
  placement?: Placement;
  focusSelector?: string;
  className?: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  // The portal mounts its contents a render later: focus once the panel is there.
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const { refs, floatingStyles, update } = useFloating({
    placement,
    strategy: "fixed",
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply: ({ availableHeight, elements }) => {
          elements.floating.style.maxHeight = `${Math.max(120, Math.floor(availableHeight))}px`;
        },
      }),
    ],
  });
  const { setReference, setFloating } = refs;

  useLayoutEffect(() => {
    const context = findAnchor() ?? opener ?? undefined;
    let last: DOMRect | null = null;
    setReference({
      getBoundingClientRect: () => {
        const el = findAnchor();
        if (el?.isConnected) last = el.getBoundingClientRect();
        else if (!last && context?.isConnected) last = context.getBoundingClientRect();
        return last ?? new DOMRect();
      },
      contextElement: context,
    });
  }, [findAnchor, opener, setReference]);

  // The anchor can change size as its label does ("+6 dB" → "+12 dB").
  useLayoutEffect(() => {
    update();
  });

  const giveBackFocus = useCallback(() => {
    const el = findAnchor();
    const target = el?.isConnected ? el : opener?.isConnected ? opener : (fallbackFocus?.() ?? null);
    target?.focus({ preventScroll: true });
  }, [findAnchor, opener, fallbackFocus]);

  const focused = useRef(false);
  useEffect(() => {
    if (!panel || focused.current) return;
    focused.current = true;
    const first =
      (focusSelector ? panel.querySelector<HTMLElement>(focusSelector) : null) ??
      panel.querySelector<HTMLElement>(TABBABLE);
    first?.focus({ preventScroll: true });
  }, [panel, focusSelector]);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      const node = e.target as Node;
      if (panelRef.current?.contains(node)) return;
      if (findAnchor()?.contains(node) || opener?.contains(node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      giveBackFocus();
      onClose();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [findAnchor, opener, onClose, giveBackFocus]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") return;
    const tabbable = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(TABBABLE));
    const edge = e.shiftKey ? tabbable[0] : tabbable[tabbable.length - 1];
    if (edge && document.activeElement === edge) {
      e.preventDefault();
      giveBackFocus();
      onClose();
    }
  };

  return (
    <FloatingPortal>
      <div
        ref={(node: HTMLDivElement | null) => {
          panelRef.current = node;
          setFloating(node);
          setPanel(node);
        }}
        role="dialog"
        aria-label={label}
        data-own-space=""
        onKeyDown={onKeyDown}
        onPointerDown={(e) => e.stopPropagation()}
        onPointerMove={(e) => e.stopPropagation()}
        className={`z-40 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-2xl border border-zinc-200 bg-white p-3 shadow-xl shadow-zinc-900/10 transition-[opacity,scale] duration-150 ease-out starting:opacity-0 motion-safe:starting:scale-[0.97] dark:border-zinc-700 dark:bg-zinc-800 dark:shadow-black/40 ${className}`}
        style={floatingStyles}
      >
        {children}
      </div>
    </FloatingPortal>
  );
}
