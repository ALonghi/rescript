"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AppWindow,
  AudioLines,
  Check,
  ChevronDown,
  ExternalLink,
  Film,
  FolderInput,
  FolderOutput,
  LayoutGrid,
  Loader2,
  Plus,
  type LucideIcon,
} from "lucide-react";
import Popover, { PopoverContent, PopoverTrigger } from "./Popover";
import { useI18n } from "./I18nProvider";
import { useEditorStore } from "@/lib/store";
import { listProjects, type ProjectMeta } from "@/lib/projects";
import { onProjectsChanged } from "@/lib/projectSync";
import {
  goToProjects,
  openProjectHere,
  openProjectInNewWindow,
  projectBusyTask,
} from "@/lib/projectNavigation";
import { isElectron } from "@/lib/platform";
import { pickProjectBundle } from "@/lib/projectBundle";
import { useBundleRequests } from "@/lib/bundleRequests";
import { formatRelativeTime, localizeRuntimeMessage } from "@/lib/i18n";
import type { MediaKind } from "@/lib/media";

/** How many recent projects the menu lists; the projects home has the rest. */
const RECENT_LIMIT = 8;

/** Keep both ends of a long name: the end (take number, extension) is often
 *  what tells two recordings apart. */
function truncateMiddle(value: string, maxLength = 40): string {
  if (value.length <= maxLength) return value;
  const keep = maxLength - 1;
  return `${value.slice(0, Math.ceil(keep / 2))}…${value.slice(value.length - Math.floor(keep / 2))}`;
}

const ITEM_SELECTOR = '[role="menuitem"],[role="menuitemradio"]';

function menuItems(root: Element | null | undefined): HTMLElement[] {
  return root ? Array.from(root.querySelectorAll<HTMLElement>(ITEM_SELECTOR)) : [];
}

/** Hover and keyboard focus share one highlight, as in a native menu. */
const ACTION_ITEM =
  "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-zinc-700 outline-none transition-colors hover:bg-zinc-100/70 focus-visible:bg-zinc-100 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent dark:text-zinc-300 dark:hover:bg-zinc-800/70 dark:focus-visible:bg-zinc-800";

/**
 * The open project's name in the editor top bar, as a menu for moving between
 * projects: back to the projects home, a new project or window, or straight to
 * a recent project — here, or alongside in another window (desktop) / tab
 * (web).
 *
 * Switching in place waits while this window is busy (preparing, transcribing,
 * exporting): leaving would throw that work away. Opening another window
 * doesn't disturb it, so that stays available. "Busy" is the same test
 * `canLeaveProject` asks about elsewhere; here the items explain and wait.
 *
 * It also exports the open project as a .rescript file — once it's saved and
 * nothing is still running on it — and imports one as a new project (the
 * work happens in ProjectBundleDialog).
 */
export default function ProjectSwitcher() {
  const { locale, t } = useI18n();
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const menuId = `${baseId}-menu`;
  const recentLabelId = `${baseId}-recent`;
  const busyId = `${baseId}-busy`;
  const exportReasonId = `${baseId}-export-reason`;

  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  /** Saving and leaving (or opening the next project) is in flight. */
  const [navigating, setNavigating] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  /** Set when the keyboard opened the menu: which end to focus once it's up. */
  const focusOnOpen = useRef<"first" | "last" | null>(null);
  const refreshSeq = useRef(0);

  const videoFile = useEditorStore((s) => s.videoFile);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const projectId = useEditorStore((s) => s.projectId);
  const status = useEditorStore((s) => s.status);
  const progressMessage = useEditorStore((s) => s.progress.message);

  const refresh = useCallback(() => {
    // Overlapping reads (a save landing while the menu opens) must not let an
    // older list overwrite a newer one.
    const seq = ++refreshSeq.current;
    void listProjects()
      .catch((err) => {
        console.warn("Failed to list projects.", err);
        return null;
      })
      .then((list) => {
        if (seq === refreshSeq.current) setProjects((prev) => list ?? prev ?? []);
      });
  }, []);

  // Warm the list so the first open doesn't flash a spinner, and again when the
  // open project changes (opening one moves it to the top).
  useEffect(() => {
    refresh();
  }, [refresh, projectId]);

  // Fresh on every open, and kept live while open: saves, deletes and new
  // thumbnails from this window or any other.
  useEffect(() => {
    if (!open) return;
    refresh();
    return onProjectsChanged(refresh);
  }, [open, refresh]);

  const setMenuOpen = useCallback(
    (next: boolean) => {
      // The menu's items go away with it; hand focus back to the trigger rather
      // than dropping it on <body> (Escape, Tab, choosing an item).
      if (!next && menuRef.current?.contains(document.activeElement)) {
        document.getElementById(triggerId)?.focus({ preventScroll: true });
      }
      setOpen(next);
    },
    [triggerId]
  );

  useEffect(() => {
    if (!open) return;
    const edge = focusOnOpen.current;
    focusOnOpen.current = null;
    if (!edge) return;
    const items = menuItems(menuRef.current);
    items[edge === "first" ? 0 : items.length - 1]?.focus({ preventScroll: true });
  }, [open]);

  const canLeave = projectBusyTask(status) === null && !navigating;
  /** What's running, when something is. */
  const runningLabel = canLeave
    ? null
    : navigating
      ? t("switcher.saving")
      : status === "exporting"
        ? t("export.renderingNative")
        : localizeRuntimeMessage(progressMessage, t) || t("common.loading");
  const busyLabel =
    runningLabel && (navigating ? runningLabel : `${runningLabel} · ${t("switcher.busy")}`);
  // The same wait for exporting it as a .rescript file, which also needs a
  // saved project (one with nothing in it never is).
  const exportReason = runningLabel
    ? navigating
      ? runningLabel
      : `${runningLabel} · ${t("bundle.exportBusy")}`
    : projectId === null
      ? t("bundle.exportUnsaved")
      : null;

  const goHome = useCallback(async () => {
    setMenuOpen(false);
    setNavigating(true);
    try {
      await goToProjects(t);
    } finally {
      setNavigating(false);
    }
  }, [setMenuOpen, t]);

  const openHere = useCallback(
    async (project: ProjectMeta) => {
      setMenuOpen(false);
      setNavigating(true);
      try {
        await openProjectHere(project.id, { name: project.name, t });
      } catch (err) {
        console.error(err);
        alert(
          err instanceof Error
            ? localizeRuntimeMessage(err.message, t)
            : t("error.openProject")
        );
        // It may have been deleted meanwhile.
        refresh();
      } finally {
        setNavigating(false);
      }
    },
    [refresh, setMenuOpen, t]
  );

  const openAlongside = useCallback(
    (id?: string) => {
      setMenuOpen(false);
      openProjectInNewWindow(id);
    },
    [setMenuOpen]
  );

  const onTriggerClick = (event: ReactMouseEvent) => {
    const opening = !open;
    // detail 0: Enter / Space rather than a pointer — move into the menu.
    if (opening && event.detail === 0) focusOnOpen.current = "first";
    setMenuOpen(opening);
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const edge = event.key === "ArrowDown" ? "first" : "last";
    if (open) {
      const items = menuItems(menuRef.current);
      items[edge === "first" ? 0 : items.length - 1]?.focus({ preventScroll: true });
      return;
    }
    focusOnOpen.current = edge;
    setMenuOpen(true);
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Tab") {
      // Leave the menu the way focus came in: back on the trigger, from where
      // the browser carries on to the next control.
      setMenuOpen(false);
      return;
    }
    const items = menuItems(menuRef.current);
    const active = document.activeElement as HTMLElement | null;
    const index = active ? items.indexOf(active) : -1;
    let target: HTMLElement | undefined;
    switch (event.key) {
      case "ArrowDown":
        target = items[(index + 1) % items.length];
        break;
      case "ArrowUp":
        target = items[index <= 0 ? items.length - 1 : index - 1];
        break;
      case "Home":
        target = items[0];
        break;
      case "End":
        target = items[items.length - 1];
        break;
      case "ArrowRight":
      case "ArrowLeft": {
        // Within a recent row: between "open here" and "open alongside".
        const row = menuItems(active?.closest("li"));
        const at = active ? row.indexOf(active) : -1;
        if (at < 0) return;
        target = row[at + (event.key === "ArrowRight" ? 1 : -1)];
        break;
      }
      default:
        return;
    }
    event.preventDefault();
    target?.focus({ preventScroll: true });
  };

  if (!videoFile) return null;

  const name = videoFile.name;
  const recent = projects?.slice(0, RECENT_LIMIT);
  const alongsideLabel = t(isElectron ? "projects.openNewWindow" : "projects.openNewTab");
  const TriggerIcon = mediaKind === "audio" ? AudioLines : Film;

  return (
    <Popover open={open} onOpenChange={setMenuOpen} placement="bottom" backdrop>
      <div className="relative z-30 flex min-w-0">
        <PopoverTrigger>
          <button
            id={triggerId}
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={menuId}
            aria-busy={navigating || undefined}
            aria-label={`${t("switcher.label")}: ${name}`}
            title={navigating ? t("switcher.saving") : name}
            onClick={onTriggerClick}
            onKeyDown={onTriggerKeyDown}
            className={`app-no-drag flex h-8 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-zinc-300 dark:focus-visible:ring-zinc-600 ${
              open
                ? "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-50"
                : "text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800 dark:hover:text-zinc-50"
            }`}
          >
            <TriggerIcon
              size={14}
              aria-hidden
              className="hidden shrink-0 text-zinc-400 sm:block dark:text-zinc-500"
            />
            <span className="min-w-0 truncate">{truncateMiddle(name)}</span>
            {navigating ? (
              <Loader2 size={14} aria-hidden className="shrink-0 animate-spin text-zinc-400" />
            ) : (
              <ChevronDown
                size={14}
                aria-hidden
                className={`shrink-0 text-zinc-400 transition-transform duration-200 dark:text-zinc-500 ${
                  open ? "rotate-180" : ""
                }`}
              />
            )}
          </button>
        </PopoverTrigger>

        <PopoverContent
          id={menuId}
          role="menu"
          aria-label={t("switcher.label")}
          className="z-40 w-[20rem] max-w-[calc(100vw-1rem)] overflow-hidden"
        >
          {/* Rendered only while open: the list is read fresh each time. */}
          {open && (
            <div ref={menuRef} onKeyDown={onMenuKeyDown}>
              {busyLabel && (
                <div
                  id={busyId}
                  className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50/70 px-3.5 py-2 text-[11px] text-zinc-500 dark:border-zinc-800 dark:bg-zinc-800/30 dark:text-zinc-400"
                >
                  <Loader2 size={12} aria-hidden className="shrink-0 animate-spin" />
                  <span className="min-w-0 truncate">{busyLabel}</span>
                </div>
              )}

              <div className="p-1.5">
                <ActionItem
                  icon={LayoutGrid}
                  label={t("switcher.allProjects")}
                  meta={projects && projects.length > 0 ? String(projects.length) : undefined}
                  disabledReason={canLeave ? null : busyLabel}
                  describedBy={busyId}
                  onSelect={() => void goHome()}
                />
                <ActionItem
                  icon={Plus}
                  label={t("switcher.newProject")}
                  disabledReason={canLeave ? null : busyLabel}
                  describedBy={busyId}
                  onSelect={() => void goHome()}
                />
                <ActionItem
                  icon={AppWindow}
                  label={t(isElectron ? "switcher.newWindow" : "switcher.newTab")}
                  onSelect={() => openAlongside()}
                />
              </div>

              <div className="border-t border-zinc-100 p-1.5 dark:border-zinc-800">
                {exportReason && (
                  <span id={exportReasonId} className="sr-only">
                    {exportReason}
                  </span>
                )}
                <ActionItem
                  icon={FolderOutput}
                  label={t("bundle.exportProject")}
                  disabledReason={exportReason}
                  describedBy={exportReasonId}
                  onSelect={() => {
                    // Focus goes back to the trigger, and from the dialog back there.
                    setMenuOpen(false);
                    useBundleRequests.getState().requestExport(null);
                  }}
                />
                <ActionItem
                  icon={FolderInput}
                  label={t("bundle.importProject")}
                  onSelect={() => {
                    setMenuOpen(false);
                    // Still inside the click, as a file picker requires.
                    pickProjectBundle(useBundleRequests.getState().requestImport);
                  }}
                />
              </div>

              {recent === undefined ? (
                <div className="flex justify-center border-t border-zinc-100 py-4 dark:border-zinc-800">
                  <Loader2 size={14} aria-hidden className="animate-spin text-zinc-400" />
                </div>
              ) : (
                recent.length > 0 && (
                  <div
                    role="group"
                    aria-labelledby={recentLabelId}
                    className="border-t border-zinc-100 p-1.5 dark:border-zinc-800"
                  >
                    <p
                      id={recentLabelId}
                      role="presentation"
                      className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500"
                    >
                      {t("switcher.recent")}
                    </p>
                    <ul role="none" className="scrollbar-thin max-h-[min(23rem,50dvh)] overflow-y-auto">
                      {recent.map((project) => {
                        const current = project.id === projectId;
                        return (
                          <RecentRow
                            key={project.id}
                            project={project}
                            current={current}
                            edited={t("projects.edited", {
                              time: formatRelativeTime(locale, project.updatedAt),
                            })}
                            disabledReason={current || canLeave ? null : busyLabel}
                            describedBy={busyId}
                            alongsideLabel={alongsideLabel}
                            onOpen={(event) => {
                              if (current) {
                                setMenuOpen(false);
                              } else if (event.metaKey || event.ctrlKey) {
                                // ⌘ / Ctrl-click opens it alongside, like a link.
                                openAlongside(project.id);
                              } else if (canLeave) {
                                void openHere(project);
                              }
                            }}
                            onOpenAlongside={() => openAlongside(project.id)}
                          />
                        );
                      })}
                    </ul>
                  </div>
                )
              )}
            </div>
          )}
        </PopoverContent>
      </div>
    </Popover>
  );
}

function ActionItem({
  icon: Icon,
  label,
  meta,
  disabledReason = null,
  describedBy,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  /** Muted trailing text (a count). */
  meta?: string;
  /** Why the item can't be used right now; null when it can. */
  disabledReason?: string | null;
  describedBy?: string;
  onSelect: () => void;
}) {
  const disabled = disabledReason !== null;
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled ? describedBy : undefined}
      title={disabledReason ?? undefined}
      onClick={() => {
        if (!disabled) onSelect();
      }}
      className={ACTION_ITEM}
    >
      <Icon size={14} aria-hidden className="shrink-0 text-zinc-400 dark:text-zinc-500" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {meta && (
        <span className="shrink-0 text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500">
          {meta}
        </span>
      )}
    </button>
  );
}

function RecentRow({
  project,
  current,
  edited,
  disabledReason,
  describedBy,
  alongsideLabel,
  onOpen,
  onOpenAlongside,
}: {
  project: ProjectMeta;
  current: boolean;
  /** "Edited 5 minutes ago". */
  edited: string;
  disabledReason: string | null;
  describedBy: string;
  alongsideLabel: string;
  onOpen: (event: ReactMouseEvent) => void;
  onOpenAlongside: () => void;
}) {
  const disabled = disabledReason !== null;
  return (
    // The whole row highlights while either of its buttons is hovered.
    <li role="none" className="group/row relative">
      <button
        type="button"
        role="menuitemradio"
        aria-checked={current}
        tabIndex={-1}
        aria-disabled={disabled || undefined}
        aria-describedby={disabled ? describedBy : undefined}
        title={disabledReason ?? project.name}
        onClick={onOpen}
        className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg py-1.5 pl-1.5 text-left outline-none transition-colors group-hover/row:bg-zinc-100/70 focus-visible:bg-zinc-100 aria-disabled:cursor-not-allowed dark:group-hover/row:bg-zinc-800/70 dark:focus-visible:bg-zinc-800 ${
          current ? "pr-3" : "pr-10"
        }`}
      >
        <span
          className={`flex min-w-0 flex-1 items-center gap-2.5 ${disabled ? "opacity-40" : ""}`}
        >
          <ProjectThumbnail kind={project.mediaKind} src={project.thumbnail} />
          <span className="min-w-0 flex-1">
            <span
              className={`block truncate text-[13px] leading-snug ${
                current
                  ? "font-medium text-zinc-900 dark:text-zinc-50"
                  : "text-zinc-700 dark:text-zinc-300"
              }`}
            >
              {project.name}
            </span>
            <span className="block truncate text-[11px] leading-snug text-zinc-400 dark:text-zinc-500">
              {edited}
            </span>
          </span>
        </span>
        {current && (
          <Check size={14} aria-hidden className="shrink-0 text-zinc-500 dark:text-zinc-400" />
        )}
      </button>
      {!current && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-label={`${alongsideLabel}: ${project.name}`}
          title={alongsideLabel}
          onClick={onOpenAlongside}
          // Revealed on hover where there is hover; always shown on touch.
          className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-zinc-400 outline-none transition hover:bg-zinc-200/80 hover:text-zinc-700 focus-visible:bg-zinc-200/80 focus-visible:text-zinc-700 focus-visible:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 pointer-fine:group-focus-within/row:opacity-100 dark:text-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-zinc-200 dark:focus-visible:bg-zinc-700 dark:focus-visible:text-zinc-200"
        >
          <ExternalLink size={13} aria-hidden />
        </button>
      )}
    </li>
  );
}

/** 16:9 poster frame for video projects that have one, else the media kind. */
function ProjectThumbnail({ kind, src }: { kind: MediaKind; src?: string }) {
  const Icon = kind === "audio" ? AudioLines : Film;
  return (
    <span className="relative flex h-[27px] w-12 shrink-0 items-center justify-center overflow-hidden rounded-[5px] bg-zinc-100 dark:bg-zinc-800">
      {src ? (
        // A small data URL from IndexedDB; next/image has nothing to optimise.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" draggable={false} className="h-full w-full object-cover" />
      ) : (
        <Icon size={14} aria-hidden className="text-zinc-400 dark:text-zinc-500" />
      )}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-zinc-900/5 dark:ring-white/10"
      />
    </span>
  );
}
