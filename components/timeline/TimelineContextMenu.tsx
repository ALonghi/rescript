"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { autoUpdate, flip, FloatingPortal, offset, shift, size, useFloating } from "@floating-ui/react";
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  Asterisk,
  Check,
  ChevronsLeft,
  Copy,
  CopyPlus,
  Flag,
  Gauge,
  Merge,
  Minus,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  Scissors,
  SquareSplitHorizontal,
  Trash2,
  Volume2,
  VolumeX,
  type LucideIcon,
} from "lucide-react";
import { formatPauseDuration } from "@/lib/insertions";
import type { MessageKey } from "@/lib/i18n/messages/en";
import { formatRate, parseRate } from "@/lib/speed";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { gainText } from "./audioMarks";
import { runTimelineCommand, type TimelineCommand } from "./timelineCommands";
import { MENU_SPEEDS, type MenuEntry, type MenuItemId, type MenuPreview } from "./timelineMenu";

const LABELS: Record<MenuItemId, MessageKey> = {
  split: "timeline.menu.split",
  "add-pause": "timeline.menu.addPause",
  "pause-length": "timeline.menu.pauseLength",
  "delete-pause": "timeline.menu.deletePause",
  "trim-start": "timeline.menu.trimStart",
  "trim-end": "timeline.menu.trimEnd",
  mute: "timeline.menu.mute",
  bleep: "timeline.menu.bleep",
  "delete-clip": "timeline.menu.deleteClip",
  restore: "timeline.menu.restore",
  join: "timeline.menu.join",
  "delete-word": "timeline.menu.deleteWord",
  "restore-word": "timeline.menu.restoreWord",
  "play-range": "timeline.menu.playRange",
  "play-around": "timeline.menu.playAround",
  "add-marker": "timeline.menu.addMarker",
  duplicate: "timeline.menu.duplicate",
  "move-to-start": "timeline.menu.moveToStart",
  "copy-to-start": "timeline.menu.copyToStart",
  "delete-range": "timeline.menu.deleteRange",
  "rename-marker": "timeline.menu.renameMarker",
  "delete-marker": "timeline.menu.deleteMarker",
};

const ICONS: Record<MenuItemId, LucideIcon> = {
  split: SquareSplitHorizontal,
  "add-pause": Pause,
  "pause-length": Pause,
  "delete-pause": Trash2,
  "trim-start": ArrowRightToLine,
  "trim-end": ArrowLeftToLine,
  mute: VolumeX,
  bleep: Asterisk,
  "delete-clip": Trash2,
  restore: RotateCcw,
  join: Merge,
  "delete-word": Scissors,
  "restore-word": RotateCcw,
  "play-range": Repeat,
  "play-around": Play,
  "add-marker": Flag,
  duplicate: CopyPlus,
  "move-to-start": ChevronsLeft,
  "copy-to-start": Copy,
  "delete-range": Scissors,
  "rename-marker": Pencil,
  "delete-marker": Trash2,
};

/** What `aria-keyshortcuts` names a shortcut glyph as. */
const ARIA_KEYS: Record<string, string> = { "⌫": "Backspace", "⇧/": "Shift+?", "↵": "Enter", "⇧M": "Shift+M", "⇧B": "Shift+B" };

/** Every focusable control in the menu, in reading order (a volume step that's off included: `StepButton`). */
const FOCUSABLE = "[data-menu-focus]:not(:disabled)";

const ROW =
  "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] text-zinc-700 outline-none dark:text-zinc-200 h-8 pointer-coarse:h-11";
const FOCUS_BG = "focus:bg-zinc-100 dark:focus:bg-zinc-800";
const CHIP = `flex h-6 min-w-9 cursor-pointer items-center justify-center rounded-md px-1.5 text-[11.5px] font-medium tabular-nums text-zinc-600 outline-none transition-colors duration-100 hover:bg-zinc-100 focus:bg-zinc-200/80 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:focus:bg-zinc-700 pointer-coarse:h-9`;

export interface OpenMenu {
  /** Client point the menu hangs from. */
  x: number;
  y: number;
  entries: MenuEntry[];
  /** Opened from the keyboard: focus starts on the first entry. */
  keyboard: boolean;
}

/**
 * The timeline's context menu: what `timelineMenu` decided, at the point it
 * was opened. Arrow keys move through it (left and right within a row of
 * lengths or the volume stepper), Enter or Space picks, Escape or a press
 * outside closes it and gives focus back. Hovering or focusing an entry that
 * changes the timeline previews the change there (`onPreview`). Volume steps
 * keep it open, so a level can be set by ear: after each, `onRefresh` hands
 * it entries decided from the edit as it now stands (the next step goes on
 * from the new level, and the reading shows it).
 */
export default function TimelineContextMenu({
  menu,
  onClose,
  onPreview,
  onRefresh,
}: {
  menu: OpenMenu;
  onClose: () => void;
  onPreview: (preview: MenuPreview | null) => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);
  // The portal mounts its contents a render later: focus once the panel is there.
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(
    typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null
  );
  const { refs, floatingStyles, placement } = useFloating({
    placement: "bottom-start",
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(4),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply: ({ availableHeight, elements }) => {
          elements.floating.style.maxHeight = `${Math.max(160, Math.floor(availableHeight))}px`;
        },
      }),
    ],
  });

  useLayoutEffect(() => {
    const { x, y } = menu;
    refs.setReference({ getBoundingClientRect: () => new DOMRect(x, y, 0, 0) });
  }, [menu, refs]);

  const close = (restore = true) => {
    onPreview(null);
    onClose();
    if (restore && returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
  };
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });

  // Focus: the first entry from the keyboard, the panel itself from a pointer.
  // Once per opening: fresh entries after a volume step leave it where it is.
  useEffect(() => {
    if (!panel) return;
    const first = panel.querySelector<HTMLElement>(FOCUSABLE);
    (menu.keyboard && first ? first : panel).focus({ preventScroll: true });
  }, [menu.x, menu.y, menu.keyboard, panel]);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      if (!panelRef.current?.contains(e.target as Node)) closeRef.current(false);
    };
    const onBlur = () => closeRef.current(false);
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onBlur);
    };
  }, []);

  const run = (command: TimelineCommand, keepOpen = false) => {
    runTimelineCommand(command, useEditorStore.getState());
    if (keepOpen) onRefresh();
    else close();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const panel = panelRef.current;
    if (!panel) return;
    const all = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
    const current = document.activeElement as HTMLElement | null;
    const row = current?.closest<HTMLElement>("[data-menu-row]") ?? null;
    const rows = Array.from(panel.querySelectorAll<HTMLElement>("[data-menu-row]"));
    const firstIn = (r: HTMLElement | undefined) => r?.querySelector<HTMLElement>(FOCUSABLE) ?? null;
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    const typing = current instanceof HTMLInputElement;
    if (typing && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const i = row ? rows.indexOf(row) : -1;
      const next = e.key === "ArrowDown" ? (i + 1) % rows.length : i <= 0 ? rows.length - 1 : i - 1;
      firstIn(rows[next])?.focus({ preventScroll: true });
      return;
    }
    if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && row && current) {
      const inRow = Array.from(row.querySelectorAll<HTMLElement>(FOCUSABLE));
      const i = inRow.indexOf(current);
      const next = inRow[i + (e.key === "ArrowRight" ? 1 : -1)];
      if (next) {
        e.preventDefault();
        next.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      (e.key === "Home" ? all[0] : all[all.length - 1])?.focus({ preventScroll: true });
    }
  };

  const previewOn = (preview: MenuPreview | undefined) => ({
    onPointerEnter: (e: { currentTarget: HTMLElement }) => {
      e.currentTarget.focus({ preventScroll: true });
      onPreview(preview ?? null);
    },
    onFocus: () => onPreview(preview ?? null),
  });

  const origin = placement.startsWith("top") ? "bottom left" : "top left";

  return (
    <FloatingPortal>
      <div
        ref={(node) => {
          panelRef.current = node;
          refs.setFloating(node);
          setPanel(node);
        }}
        role="menu"
        aria-label={t("timeline.menu.label")}
        tabIndex={-1}
        data-own-space=""
        onKeyDown={onKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        onPointerLeave={() => onPreview(null)}
        className="z-50 min-w-[15.5rem] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-xl border border-zinc-200/90 bg-white/95 p-1 shadow-xl shadow-zinc-900/10 outline-none backdrop-blur-xl transition-[opacity,scale] duration-150 ease-out starting:opacity-0 motion-safe:starting:scale-[0.97] dark:border-zinc-700/80 dark:bg-zinc-900/95 dark:shadow-black/50"
        style={{ ...floatingStyles, transformOrigin: origin }}
      >
        {menu.entries.map((entry, i) => {
          switch (entry.kind) {
            case "separator":
              return <div key={`sep-${i}`} role="separator" className="mx-2 my-1 h-px bg-zinc-100 dark:bg-zinc-800" />;
            case "item": {
              const Icon = ICONS[entry.id];
              const toggle = entry.id === "mute" || entry.id === "bleep";
              return (
                <div key={entry.id} data-menu-row>
                  <button
                    type="button"
                    data-menu-focus
                    role={toggle ? "menuitemcheckbox" : "menuitem"}
                    {...(toggle ? { "aria-checked": !!entry.checked } : {})}
                    aria-keyshortcuts={entry.shortcut ? (ARIA_KEYS[entry.shortcut] ?? entry.shortcut) : undefined}
                    onClick={() => run(entry.command)}
                    {...previewOn(entry.preview)}
                    className={`${ROW} cursor-pointer ${
                      entry.destructive
                        ? "focus:bg-red-50 focus:text-red-600 dark:focus:bg-red-950/50 dark:focus:text-red-400"
                        : FOCUS_BG
                    }`}
                  >
                    <Icon size={14} aria-hidden className="shrink-0 opacity-60" />
                    <span className="min-w-0 flex-1 truncate">{t(LABELS[entry.id])}</span>
                    {toggle && entry.checked && <Check size={14} aria-hidden className="shrink-0 text-indigo-500 dark:text-indigo-400" />}
                    {entry.shortcut && <Shortcut>{entry.shortcut}</Shortcut>}
                  </button>
                </div>
              );
            }
            case "lengths": {
              const Icon = ICONS[entry.id];
              return (
                <div
                  key={entry.id}
                  data-menu-row
                  role="group"
                  aria-label={t(LABELS[entry.id])}
                  onPointerEnter={() => onPreview(null)}
                  className={`${ROW} cursor-default`}
                >
                  <Icon size={14} aria-hidden className="shrink-0 opacity-60" />
                  <span className="min-w-0 flex-1 truncate">{t(LABELS[entry.id])}</span>
                  <span className="flex items-center gap-0.5">
                    {entry.options.map((option) => (
                      <button
                        key={option.seconds}
                        type="button"
                        data-menu-focus
                        role={entry.id === "pause-length" ? "menuitemradio" : "menuitem"}
                        {...(entry.id === "pause-length" ? { "aria-checked": option.current } : {})}
                        aria-label={`${t(LABELS[entry.id])} ${formatPauseDuration(option.seconds)}`}
                        onClick={() => run(option.command)}
                        onPointerEnter={(e) => e.currentTarget.focus({ preventScroll: true })}
                        className={`${CHIP} ${
                          option.current ? "bg-sky-100 text-sky-700 dark:bg-sky-900/60 dark:text-sky-300" : ""
                        }`}
                      >
                        {formatPauseDuration(option.seconds)}
                      </button>
                    ))}
                  </span>
                  {entry.shortcut && <Shortcut>{entry.shortcut}</Shortcut>}
                </div>
              );
            }
            case "speed":
              return (
                <div
                  key="speed"
                  data-menu-row
                  role="group"
                  aria-label={t("timeline.menu.speed")}
                  onPointerEnter={() => onPreview(null)}
                  className={`${ROW} cursor-default`}
                >
                  <Gauge size={14} aria-hidden className="shrink-0 opacity-60" />
                  <span className="flex min-w-0 flex-1 items-center gap-0.5">
                    {entry.options.map((option) => (
                      <button
                        key={option.rate}
                        type="button"
                        data-menu-focus
                        role="menuitemradio"
                        aria-checked={option.current}
                        aria-label={`${t("timeline.menu.speed")} ${formatRate(option.rate)}`}
                        onClick={() => run(option.command)}
                        onPointerEnter={(e) => e.currentTarget.focus({ preventScroll: true })}
                        className={`${CHIP} ${option.current ? "bg-sky-100 text-sky-700 dark:bg-sky-900/60 dark:text-sky-300" : ""}`}
                      >
                        {formatRate(option.rate)}
                      </button>
                    ))}
                  </span>
                  <SpeedField
                    label={t("timeline.menu.customSpeed")}
                    current={entry.current}
                    onRate={(rate) => run({ type: "speed", range: entry.range, rate })}
                  />
                </div>
              );
            case "volume": {
              const { level } = entry;
              const reading = level.mixed
                ? t("audio.volume.mixed")
                : level.muted
                  ? t(level.bleep ? "audio.bleeped" : "audio.muted")
                  : gainText(level.gainDb);
              return (
                <div
                  key="volume"
                  data-menu-row
                  role="group"
                  aria-label={t("timeline.menu.volume")}
                  onPointerEnter={() => onPreview(null)}
                  className={`${ROW} cursor-default`}
                >
                  <Volume2 size={14} aria-hidden className="shrink-0 opacity-60" />
                  <span className="min-w-0 flex-1 truncate">{t("timeline.menu.volume")}</span>
                  <span className="flex items-center gap-0.5">
                    <StepButton label={t("timeline.menu.quieter")} disabled={!entry.down} onPress={() => entry.down && run(entry.down, true)}>
                      <Minus size={12} aria-hidden />
                    </StepButton>
                    <span aria-live="polite" className="min-w-12 text-center text-[11.5px] font-medium tabular-nums text-zinc-600 dark:text-zinc-300">
                      {reading}
                    </span>
                    <StepButton label={t("timeline.menu.louder")} disabled={!entry.up} onPress={() => entry.up && run(entry.up, true)}>
                      <Plus size={12} aria-hidden />
                    </StepButton>
                  </span>
                </div>
              );
            }
          }
        })}
      </div>
    </FloatingPortal>
  );
}

function Shortcut({ children }: { children: ReactNode }) {
  return (
    <kbd className="ml-1 shrink-0 font-sans text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
      {children}
    </kbd>
  );
}

/**
 * A speed typed by hand ("1.1", "110%"): set on Return. Shows the current
 * speed when it isn't one of the presets; an unusable value is marked and
 * left for correcting.
 */
function SpeedField({ label, current, onRate }: { label: string; current: number | null; onRate: (rate: number) => void }) {
  const custom = current !== null && !MENU_SPEEDS.some((r) => Math.abs(r - current) < 1e-3);
  const [text, setText] = useState(custom ? String(Number(current!.toFixed(2))) : "");
  const [invalid, setInvalid] = useState(false);
  return (
    <label className="relative flex shrink-0 items-center">
      <input
        type="text"
        inputMode="decimal"
        data-menu-focus
        aria-label={label}
        aria-invalid={invalid || undefined}
        value={text}
        placeholder="1.1"
        onChange={(e) => {
          setText(e.target.value);
          setInvalid(false);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          const rate = parseRate(text);
          if (rate === null) setInvalid(true);
          else onRate(rate);
        }}
        onPointerEnter={(e) => e.currentTarget.focus({ preventScroll: true })}
        className={`h-6 w-[3.25rem] rounded-md bg-zinc-100/80 pr-4 pl-1.5 text-right text-[11.5px] font-medium tabular-nums text-zinc-700 outline-none ring-1 ring-inset transition-[box-shadow,background-color] duration-100 placeholder:text-zinc-400 focus:bg-white focus:ring-sky-400 dark:bg-zinc-800 dark:text-zinc-200 dark:placeholder:text-zinc-500 dark:focus:bg-zinc-900 pointer-coarse:h-9 ${
          invalid ? "ring-red-400 dark:ring-red-500" : custom ? "ring-sky-300 dark:ring-sky-700" : "ring-transparent"
        }`}
      />
      <span aria-hidden className="pointer-events-none absolute right-1.5 text-[11px] text-zinc-400 dark:text-zinc-500">
        ×
      </span>
    </label>
  );
}

/**
 * A volume step. At the end of the range it's off but keeps focus (and its
 * place in the arrow keys' order), as a menu's disabled items do: the step
 * that took it there would otherwise drop focus out of the menu, and the
 * menu's keys with it.
 */
function StepButton({
  label,
  disabled,
  onPress,
  children,
}: {
  label: string;
  disabled: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-menu-focus
      role="menuitem"
      aria-label={label}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) onPress();
      }}
      onPointerEnter={(e) => e.currentTarget.focus({ preventScroll: true })}
      className={`${CHIP} min-w-6 px-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-35`}
    >
      {children}
    </button>
  );
}
