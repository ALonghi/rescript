"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import Image from "next/image";
import { FloatingPortal } from "@floating-ui/react";
import {
  AppWindow,
  ArrowDownUp,
  AudioLines,
  ChevronDown,
  Ellipsis,
  ExternalLink,
  Film,
  FolderOpen,
  Info,
  LayoutGrid,
  List,
  Loader2,
  Search,
  SearchX,
  Trash2,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { useI18n } from "./I18nProvider";
import { POPOVER_PANEL } from "./Popover";
import { usePopover } from "@/hooks/usePopover";
import { formatTime } from "@/lib/edits";
import { formatRelativeTime, localizeRuntimeMessage } from "@/lib/i18n";
import { isElectron } from "@/lib/platform";
import {
  getStorageUsage,
  listProjects,
  type ProjectMeta,
  type StorageUsage,
} from "@/lib/projects";
import {
  PROJECT_SORTS,
  filterProjects,
  formatBytes,
  isStorageNearlyFull,
  loadProjectSort,
  loadProjectView,
  placeholderWaveform,
  saveProjectSort,
  saveProjectView,
  sortProjects,
  splitExtension,
  type ProjectSort,
  type ProjectView,
} from "@/lib/projectLibrary";
import { openProjectHere, openProjectInNewWindow } from "@/lib/projectNavigation";
import { isProjectOpenElsewhere, onProjectsChanged } from "@/lib/projectSync";
import { ensureProjectThumbnail } from "@/lib/projectThumbnail";
import { useEditorStore } from "@/lib/store";

/** Autosave in any window announces a change every few edits; coalesce them. */
const REFRESH_DEBOUNCE_MS = 300;
/** formatRelativeTime says "now" below this; the card says "Edited just now". */
const JUST_NOW_MS = 45_000;

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 dark:focus-visible:outline-zinc-400";

type MenuState = {
  project: ProjectMeta;
  /** The project's "more" button: focus goes back there when the menu closes. */
  trigger: HTMLElement;
  /** Opened by right-click: anchored at the pointer instead of the button. */
  point: { x: number; y: number } | null;
};

type Formatters = {
  edited: (project: ProjectMeta) => string;
  tooltip: (project: ProjectMeta) => string;
  created: (project: ProjectMeta) => string;
  kind: (project: ProjectMeta) => string;
};

/** Run `fn` once the current frame has been painted. */
function afterPaint(fn: () => void) {
  requestAnimationFrame(() => setTimeout(fn, 0));
}

/** A zero-size anchor at a viewport point (right-click menus). */
function pointAnchor(x: number, y: number) {
  return {
    getBoundingClientRect: () => ({
      x,
      y,
      top: y,
      left: x,
      right: x,
      bottom: y,
      width: 0,
      height: 0,
    }),
  };
}

/**
 * The project library on the home screen: every saved project as poster-frame
 * cards or a compact list, with search, sorting and per-project actions (open
 * here, in a new window / tab, delete — from the "more" button or a
 * right-click).
 *
 * Projects live in IndexedDB, shared by every window and tab of the app, so
 * the list refreshes itself whenever any of them saves or deletes one, and
 * when this window comes back into focus. Above the list go notes about that
 * shared state: storage running out, or the project this window had open
 * having been deleted elsewhere.
 */
export default function ProjectLibrary() {
  const { locale, t } = useI18n();
  const removeProject = useEditorStore((s) => s.removeProject);
  const homeNotice = useEditorStore((s) => s.homeNotice);
  const setHomeNotice = useEditorStore((s) => s.setHomeNotice);
  const uid = useId();
  const headingId = `${uid}-heading`;
  const menuId = `${uid}-menu`;

  /** null until the first load finishes. */
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [storage, setStorage] = useState<StorageUsage | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProjectSort>(loadProjectSort);
  const [view, setView] = useState<ProjectView>(loadProjectView);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  // Relative times ("5 minutes ago") are rendered against this, re-read on
  // every refresh and once a minute so they never go stale on screen.
  const [now, setNow] = useState(() => Date.now());

  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const opening = useRef(false);

  // ── Data ──────────────────────────────────────────────────────────────────

  const latestRefresh = useRef(0);
  const refresh = useCallback(async () => {
    const run = ++latestRefresh.current;
    let rows: ProjectMeta[];
    try {
      rows = await listProjects();
    } catch (err) {
      console.warn("Failed to list saved projects.", err);
      rows = [];
    }
    // Overlapping refreshes can finish out of order; only the newest lands.
    if (run !== latestRefresh.current) return;
    setProjects(rows);
    setNow(Date.now());
    const usage = await getStorageUsage();
    if (run === latestRefresh.current) setStorage(usage);
  }, []);

  useEffect(() => {
    // IndexedDB is an external store shared with other windows: load now,
    // then follow their saves / deletes and catch up whenever we regain focus.
    void refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = onProjectsChanged(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), REFRESH_DEBOUNCE_MS);
    });
    const onFocus = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe();
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Video projects saved before thumbnails existed (or whose first attempt
  // didn't finish) get one in the background; each arrival refreshes the list.
  // Leaving the screen drops whatever hasn't started.
  const thumbnailJobs = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    thumbnailJobs.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const signal = thumbnailJobs.current?.signal;
    if (!projects || !signal) return;
    for (const p of projects) {
      if (p.mediaKind === "video" && !p.thumbnail) {
        void ensureProjectThumbnail(p.id, undefined, signal);
      }
    }
  }, [projects]);

  const visible = useMemo(
    () => (projects ? sortProjects(filterProjects(projects, query, locale), sort, locale) : []),
    [projects, query, sort, locale]
  );

  // ── Formatting ────────────────────────────────────────────────────────────

  const format = useMemo<Formatters>(() => {
    const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
    const dateTime = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    return {
      edited: (p) =>
        now - p.updatedAt < JUST_NOW_MS
          ? t("projects.editedJustNow")
          : t("projects.edited", { time: formatRelativeTime(locale, p.updatedAt, now) }),
      created: (p) => t("projects.created", { date: date.format(p.createdAt) }),
      tooltip: (p) =>
        [
          p.name,
          t("projects.edited", { time: dateTime.format(p.updatedAt) }),
          t("projects.created", { date: date.format(p.createdAt) }),
        ].join("\n"),
      kind: (p) => (p.mediaKind === "audio" ? t("export.audio") : t("export.video")),
    };
  }, [locale, now, t]);

  const countLabel = useCallback(
    (count: number) =>
      count === 1
        ? t("projects.countOne")
        : t("projects.count", { count: new Intl.NumberFormat(locale).format(count) }),
    [locale, t]
  );

  // ── Actions ───────────────────────────────────────────────────────────────

  const focusProject = useCallback((id: string | null) => {
    requestAnimationFrame(() => {
      const target = id
        ? listRef.current?.querySelector<HTMLElement>(`[data-open-id="${CSS.escape(id)}"]`)
        : null;
      (target ?? headingRef.current)?.focus();
    });
  }, []);

  const open = useCallback(
    async (project: ProjectMeta) => {
      if (opening.current) return;
      opening.current = true;
      setOpeningId(project.id);
      try {
        // "opened" unmounts this screen; "focused-elsewhere" (desktop) raised
        // the window that already has it; "cancelled" means the user declined
        // a second copy in another tab.
        await openProjectHere(project.id, { name: project.name, t });
      } catch (err) {
        console.error(err);
        alert(
          err instanceof Error
            ? localizeRuntimeMessage(err.message, t)
            : t("error.openProject")
        );
        await refresh();
      } finally {
        opening.current = false;
        setOpeningId(null);
      }
    },
    [refresh, t]
  );

  const remove = useCallback(
    async (project: ProjectMeta, returnFocusTo?: HTMLElement | null) => {
      // Deleting closes it wherever it's open (unsaved there, or the save
      // would bring it back), so say so when it's open elsewhere.
      const openElsewhere = await isProjectOpenElsewhere(project.id);
      const message = openElsewhere
        ? t(isElectron ? "projects.confirmDeleteOpenWindow" : "projects.confirmDeleteOpenTab", {
            name: project.name,
          })
        : t("projects.confirmDelete", { name: project.name });
      if (!confirm(message)) {
        returnFocusTo?.focus({ preventScroll: true });
        return;
      }
      // Keep keyboard focus in the list: on the next project, else the one before.
      const index = visible.findIndex((p) => p.id === project.id);
      const neighbor = visible[index + 1] ?? visible[index - 1] ?? null;
      setProjects((prev) => prev?.filter((p) => p.id !== project.id) ?? prev);
      try {
        await removeProject(project.id);
      } catch (err) {
        console.error(err);
        alert(t("error.removeProject"));
      }
      focusProject(neighbor?.id ?? null);
      await refresh();
    },
    [focusProject, refresh, removeProject, t, visible]
  );

  // While searching, the list keeps up to a screenful of its height, so fewer
  // results don't pull the page (and the search field) out from under you.
  const [reservedHeight, setReservedHeight] = useState<number | null>(null);
  const updateQuery = (next: string) => {
    if (next && !query) {
      const height = listRef.current?.offsetHeight ?? 0;
      setReservedHeight(Math.min(height, window.innerHeight));
    } else if (!next) {
      setReservedHeight(null);
    }
    setQuery(next);
  };

  const chooseView = (next: ProjectView) => {
    setView(next);
    saveProjectView(next);
  };

  const chooseSort = (next: ProjectSort) => {
    setSort(next);
    saveProjectSort(next);
  };

  // ── Menu ──────────────────────────────────────────────────────────────────

  // A menu whose project was deleted (here or in another window) closes.
  const activeMenu =
    menu && projects?.some((p) => p.id === menu.project.id) ? menu : null;

  const { refs, setFloating, floatingStyles } = usePopover({
    open: activeMenu !== null,
    placement: activeMenu?.point ? "bottom-start" : "bottom-end",
    offsetMain: activeMenu?.point ? 2 : 6,
  });

  const openMenu = useCallback(
    (project: ProjectMeta, trigger: HTMLElement, point: MenuState["point"]) => {
      refs.setPositionReference(point ? pointAnchor(point.x, point.y) : trigger);
      setMenu({ project, trigger, point });
    },
    [refs]
  );

  const closeMenu = useCallback(
    (returnFocus: boolean) => {
      if (returnFocus) activeMenu?.trigger.focus({ preventScroll: true });
      setMenu(null);
    },
    [activeMenu]
  );

  // Like a native menu: focus moves to the first item as it appears (the
  // portal mounts a render late, so this hangs off the panel's ref rather
  // than an effect), and the menu closes when the window loses focus.
  const menuPanelRef = useCallback(
    (node: HTMLDivElement | null) => {
      setFloating(node);
      node
        ?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')
        ?.focus({ preventScroll: true });
    },
    [setFloating]
  );
  useEffect(() => {
    if (!activeMenu) return;
    const onBlur = () => setMenu(null);
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [activeMenu]);

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')
    );
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus();
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusAt(index + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusAt(index < 0 ? -1 : index - 1);
        break;
      case "Home":
        event.preventDefault();
        focusAt(0);
        break;
      case "End":
        event.preventDefault();
        focusAt(-1);
        break;
      case "Escape":
      case "Tab":
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        break;
    }
  };

  const runMenuAction = (action: (project: ProjectMeta, trigger: HTMLElement) => void) => {
    if (!activeMenu) return;
    const { project, trigger } = activeMenu;
    setMenu(null);
    action(project, trigger);
  };

  const openFromContextMenu = (project: ProjectMeta, event: ReactMouseEvent<HTMLElement>) => {
    const trigger = listRef.current?.querySelector<HTMLElement>(
      `[data-menu-id="${CSS.escape(project.id)}"]`
    );
    if (!trigger) return;
    event.preventDefault();
    // The context-menu key / Shift+F10 report no pointer position: use the button.
    const fromPointer = event.clientX !== 0 || event.clientY !== 0;
    openMenu(project, trigger, fromPointer ? { x: event.clientX, y: event.clientY } : null);
  };

  const onItemKeyDown = (project: ProjectMeta, event: ReactKeyboardEvent<HTMLElement>) => {
    if (
      event.key === "Delete" ||
      (event.key === "Backspace" && (event.metaKey || event.ctrlKey))
    ) {
      event.preventDefault();
      void remove(project, event.currentTarget);
    }
  };

  // ── Render ────────────────────────────────────────────────────────────────

  const total = projects?.length ?? 0;
  const hasProjects = total > 0;
  // Saves start failing when storage runs out; warn while deleting projects
  // can still head that off.
  const storageNearlyFull = hasProjects && storage !== null && isStorageNearlyFull(storage);
  const trimmedQuery = query.trim();
  const sortLabels: Record<ProjectSort, string> = {
    edited: t("projects.sortEdited"),
    created: t("projects.sortCreated"),
    name: t("projects.sortName"),
  };
  const newWindowLabel = isElectron ? t("projects.openNewWindow") : t("projects.openNewTab");
  const NewWindowIcon = isElectron ? AppWindow : ExternalLink;

  const itemProps = (project: ProjectMeta) => ({
    project,
    format,
    opening: openingId === project.id,
    menuOpen: activeMenu?.project.id === project.id,
    menuId,
    ids: {
      name: `${uid}-name-${project.id}`,
      meta: `${uid}-meta-${project.id}`,
    },
    moreLabel: t("projects.moreActions", { name: project.name }),
    onOpen: () => void open(project),
    onMenu: (trigger: HTMLElement) => openMenu(project, trigger, null),
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => openFromContextMenu(project, event),
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => onItemKeyDown(project, event),
  });

  return (
    <section aria-labelledby={headingId} className="@container mt-8">
      <div className="mb-3.5 flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1">
          <h2
            id={headingId}
            ref={headingRef}
            tabIndex={-1}
            className="text-[15px] font-semibold tracking-tight text-zinc-900 outline-none dark:text-zinc-50"
          >
            {t("projects.title")}
          </h2>
          {hasProjects && (
            <p className="mt-0.5 text-[12px] text-zinc-500 dark:text-zinc-400">
              {countLabel(total)}
              {storage && (
                <>
                  {" · "}
                  <span
                    className={
                      storageNearlyFull ? "font-medium text-amber-700 dark:text-amber-400" : undefined
                    }
                  >
                    {t("projects.storage", {
                      used: formatBytes(storage.usage, locale),
                      quota: formatBytes(storage.quota, locale),
                    })}
                  </span>
                </>
              )}
            </p>
          )}
        </div>

        {hasProjects && (
          <div className="flex w-full items-center gap-2 @xl:w-auto">
            <div className="relative min-w-0 flex-1 @xl:w-60 @xl:flex-none">
              <Search
                size={14}
                aria-hidden
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400 dark:text-zinc-500"
              />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(e) => updateQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && query) {
                    e.preventDefault();
                    updateQuery("");
                  }
                }}
                placeholder={t("projects.search")}
                aria-label={t("projects.search")}
                autoComplete="off"
                spellCheck={false}
                className="h-8 w-full appearance-none rounded-lg border border-zinc-200 bg-white pl-8 pr-8 text-[13px] text-zinc-800 shadow-xs shadow-zinc-900/[0.03] outline-none transition placeholder:text-zinc-400 hover:border-zinc-300 focus:border-zinc-400 focus:ring-3 focus:ring-zinc-900/[0.06] dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-100 dark:shadow-none dark:placeholder:text-zinc-500 dark:hover:border-zinc-600 dark:focus:border-zinc-500 dark:focus:ring-white/[0.06] [&::-webkit-search-cancel-button]:hidden"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    updateQuery("");
                    searchRef.current?.focus();
                  }}
                  aria-label={t("projects.clearSearch")}
                  title={t("projects.clearSearch")}
                  className={`absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 ${FOCUS_RING}`}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            <label
              title={t("projects.sortLabel")}
              className="relative flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 bg-white pl-2.5 pr-2 text-[13px] text-zinc-700 shadow-xs shadow-zinc-900/[0.03] transition hover:border-zinc-300 hover:bg-zinc-50 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-zinc-500 dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-200 dark:shadow-none dark:hover:border-zinc-600 dark:hover:bg-zinc-800 dark:has-[:focus-visible]:outline-zinc-400"
            >
              <ArrowDownUp size={14} aria-hidden className="text-zinc-400 dark:text-zinc-500" />
              <span aria-hidden className="hidden whitespace-nowrap @md:inline">
                {sortLabels[sort]}
              </span>
              <ChevronDown size={13} aria-hidden className="text-zinc-400 dark:text-zinc-500" />
              <select
                value={sort}
                onChange={(e) => {
                  const next = PROJECT_SORTS.find((s) => s === e.target.value);
                  if (next) chooseSort(next);
                }}
                aria-label={t("projects.sortLabel")}
                className="absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0"
              >
                {PROJECT_SORTS.map((s) => (
                  <option key={s} value={s}>
                    {sortLabels[s]}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex h-8 shrink-0 items-center gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800/80">
              <ViewButton
                label={t("projects.viewGrid")}
                icon={LayoutGrid}
                selected={view === "grid"}
                onSelect={() => chooseView("grid")}
              />
              <ViewButton
                label={t("projects.viewList")}
                icon={List}
                selected={view === "list"}
                onSelect={() => chooseView("list")}
              />
            </div>
          </div>
        )}
      </div>

      {(homeNotice || storageNearlyFull) && (
        <div className="mb-3.5 flex flex-col gap-2">
          {homeNotice && (
            <Callout
              icon={Info}
              dismissLabel={t("common.close")}
              onDismiss={() => {
                setHomeNotice(null);
                // The button goes with the note; keep focus in the library.
                headingRef.current?.focus({ preventScroll: true });
              }}
            >
              {t(isElectron ? "projects.deletedElsewhereWindow" : "projects.deletedElsewhereTab", {
                name: homeNotice.name,
              })}
            </Callout>
          )}
          {storageNearlyFull && (
            <Callout icon={TriangleAlert} tone="warning">
              {t("projects.storageAlmostFull")}
            </Callout>
          )}
        </div>
      )}

      {/* Result count for screen readers while searching. */}
      <p className="sr-only" aria-live="polite">
        {trimmedQuery && hasProjects ? countLabel(visible.length) : ""}
      </p>

      <div ref={listRef} style={reservedHeight ? { minHeight: reservedHeight } : undefined}>
        {projects === null ? null : !hasProjects ? (
          <EmptyState icon={FolderOpen}>
            <p className="max-w-xs text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              {t("projects.empty")}
            </p>
          </EmptyState>
        ) : visible.length === 0 ? (
          <EmptyState icon={SearchX}>
            <p className="max-w-sm break-words text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              {t("projects.noMatches", { query: trimmedQuery })}
            </p>
            <button
              type="button"
              onClick={() => {
                updateQuery("");
                searchRef.current?.focus();
              }}
              className={`mt-3 cursor-pointer rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 transition hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-zinc-600 dark:hover:bg-zinc-800 ${FOCUS_RING}`}
            >
              {t("projects.clearSearch")}
            </button>
          </EmptyState>
        ) : view === "grid" ? (
          <ul role="list" className="grid grid-cols-1 gap-3 @xs:grid-cols-2 @2xl:grid-cols-3 @2xl:gap-4">
            {visible.map((p) => (
              <ProjectCard key={p.id} {...itemProps(p)} />
            ))}
          </ul>
        ) : (
          <ul
            role="list"
            className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs shadow-zinc-900/[0.03] dark:border-zinc-800 dark:bg-zinc-900 dark:shadow-none"
          >
            {visible.map((p) => (
              <ProjectRow key={p.id} {...itemProps(p)} />
            ))}
          </ul>
        )}
      </div>

      {activeMenu && (
        <FloatingPortal>
          {/* Catches the outside press (Electron drag regions swallow it). */}
          <div
            aria-hidden
            className="app-no-drag fixed inset-0 z-40"
            onPointerDown={() => closeMenu(true)}
            onContextMenu={(e) => {
              e.preventDefault();
              closeMenu(true);
            }}
          />
          <div
            id={menuId}
            ref={menuPanelRef}
            style={floatingStyles}
            role="menu"
            aria-label={t("projects.moreActions", { name: activeMenu.project.name })}
            onKeyDown={onMenuKeyDown}
            className={`${POPOVER_PANEL} app-no-drag z-50 w-56 p-1 transition-[opacity,scale] duration-100 ease-out starting:opacity-0 motion-safe:starting:scale-[0.97] ${
              activeMenu.point ? "origin-top-left" : "origin-top-right"
            }`}
          >
            <p className="truncate px-2.5 pb-1 pt-1.5 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
              {activeMenu.project.name}
            </p>
            <MenuItem
              icon={FolderOpen}
              disabled={openingId !== null}
              onSelect={() => runMenuAction((p) => void open(p))}
            >
              {t("projects.open")}
            </MenuItem>
            <MenuItem
              icon={NewWindowIcon}
              onSelect={() =>
                runMenuAction((p, trigger) => {
                  trigger.focus({ preventScroll: true });
                  openProjectInNewWindow(p.id);
                })
              }
            >
              {newWindowLabel}
            </MenuItem>
            <div role="separator" className="mx-1 my-1 h-px bg-zinc-100 dark:bg-zinc-800" />
            <MenuItem
              icon={Trash2}
              danger
              onSelect={() =>
                runMenuAction((p, trigger) => {
                  trigger.focus({ preventScroll: true });
                  // confirm() freezes the screen as last painted: let the
                  // closed menu disappear first.
                  afterPaint(() => void remove(p, trigger));
                })
              }
            >
              {t("projects.delete")}
            </MenuItem>
          </div>
        </FloatingPortal>
      )}
    </section>
  );
}

// ── Pieces ──────────────────────────────────────────────────────────────────

type ItemProps = {
  project: ProjectMeta;
  format: Formatters;
  opening: boolean;
  menuOpen: boolean;
  menuId: string;
  ids: { name: string; meta: string };
  moreLabel: string;
  onOpen: () => void;
  onMenu: (trigger: HTMLElement) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
};

/** Grid item: poster frame on top, name and last edit below. */
function ProjectCard({
  project: p,
  format,
  opening,
  menuOpen,
  menuId,
  ids,
  moreLabel,
  onOpen,
  onMenu,
  onContextMenu,
  onKeyDown,
}: ItemProps) {
  const KindIcon = p.mediaKind === "audio" ? AudioLines : Film;
  return (
    <li
      aria-busy={opening || undefined}
      className="group/item relative min-w-0 transition-[opacity,translate] duration-300 ease-out starting:opacity-0 motion-safe:starting:translate-y-1"
    >
      <button
        type="button"
        data-open-id={p.id}
        onClick={onOpen}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        title={format.tooltip(p)}
        aria-labelledby={ids.name}
        aria-describedby={ids.meta}
        className={`flex w-full cursor-pointer flex-col overflow-hidden rounded-xl border bg-white text-left transition-[border-color,box-shadow,scale] duration-200 ease-out hover:border-zinc-300 hover:shadow-md hover:shadow-zinc-900/[0.07] motion-safe:active:scale-[0.99] dark:bg-zinc-900 dark:hover:border-zinc-700 dark:hover:shadow-black/30 ${FOCUS_RING} ${
          menuOpen
            ? "border-zinc-300 shadow-md shadow-zinc-900/[0.07] dark:border-zinc-700 dark:shadow-black/30"
            : "border-zinc-200 shadow-xs shadow-zinc-900/[0.04] dark:border-zinc-800 dark:shadow-none"
        }`}
      >
        <span className="relative block aspect-video w-full overflow-hidden border-b border-zinc-100 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-800">
          <ProjectThumb project={p} />
          {p.duration > 0 && (
            <span className="absolute bottom-1.5 right-1.5 inline-flex items-center gap-1 rounded-md bg-zinc-950/60 px-1.5 py-0.5 text-[11px] font-medium leading-4 tabular-nums text-white backdrop-blur-sm">
              <KindIcon size={11} aria-hidden className="opacity-80" />
              {formatTime(p.duration)}
            </span>
          )}
          {opening && <BusyOverlay />}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5 py-2.5 pl-3 pr-10">
          <ProjectName
            id={ids.name}
            name={p.name}
            narrowExt
            className="text-[13px] font-medium text-zinc-800 dark:text-zinc-100"
          />
          <span id={ids.meta} className="truncate text-[11.5px] text-zinc-500 dark:text-zinc-400">
            {format.edited(p)}
            <span className="sr-only">
              {` · ${format.kind(p)}${p.duration > 0 ? ` · ${formatTime(p.duration)}` : ""} · ${format.created(p)}`}
            </span>
          </span>
        </span>
      </button>
      <MoreButton
        projectId={p.id}
        label={moreLabel}
        expanded={menuOpen}
        menuId={menuId}
        onMenu={onMenu}
        className="absolute bottom-2.5 right-1.5"
      />
    </li>
  );
}

/** List item: small frame, name, last edit, duration (and creation date when wide). */
function ProjectRow({
  project: p,
  format,
  opening,
  menuOpen,
  menuId,
  ids,
  moreLabel,
  onOpen,
  onMenu,
  onContextMenu,
  onKeyDown,
}: ItemProps) {
  return (
    <li
      aria-busy={opening || undefined}
      className="group/item relative border-t border-zinc-100 transition-opacity duration-300 ease-out first:border-t-0 starting:opacity-0 dark:border-zinc-800/80"
    >
      <button
        type="button"
        data-open-id={p.id}
        onClick={onOpen}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        title={format.tooltip(p)}
        aria-labelledby={ids.name}
        aria-describedby={ids.meta}
        className={`flex w-full cursor-pointer items-center gap-3 py-2 pl-2.5 pr-12 text-left transition-colors hover:bg-zinc-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-zinc-500 dark:hover:bg-zinc-800/50 dark:focus-visible:outline-zinc-400 ${
          menuOpen ? "bg-zinc-50 dark:bg-zinc-800/50" : ""
        }`}
      >
        <span className="relative aspect-video w-16 shrink-0 overflow-hidden rounded-md bg-zinc-100 dark:bg-zinc-800">
          <ProjectThumb project={p} compact />
          <span aria-hidden className="pointer-events-none absolute inset-0 rounded-md ring-1 ring-inset ring-zinc-900/[0.06] dark:ring-white/[0.06]" />
          {opening && <BusyOverlay compact />}
        </span>
        <span className="min-w-0 flex-1">
          <ProjectName
            id={ids.name}
            name={p.name}
            className="text-[13px] font-medium text-zinc-800 dark:text-zinc-100"
          />
          <span
            id={ids.meta}
            className="mt-0.5 block truncate text-[11.5px] text-zinc-500 dark:text-zinc-400"
          >
            {format.edited(p)} · {format.kind(p)}
            <span className="@2xl:sr-only">
              {p.duration > 0 ? ` · ${formatTime(p.duration)}` : ""}
            </span>
            <span className="sr-only">{` · ${format.created(p)}`}</span>
          </span>
        </span>
        <span
          aria-hidden
          className="hidden w-16 shrink-0 text-right text-[12px] tabular-nums text-zinc-500 @2xl:block dark:text-zinc-400"
        >
          {p.duration > 0 ? formatTime(p.duration) : ""}
        </span>
        <span
          aria-hidden
          className="hidden w-36 shrink-0 truncate text-right text-[12px] text-zinc-400 @2xl:block dark:text-zinc-500"
        >
          {format.created(p)}
        </span>
      </button>
      <MoreButton
        projectId={p.id}
        label={moreLabel}
        expanded={menuOpen}
        menuId={menuId}
        onMenu={onMenu}
        className="absolute right-2 top-1/2 -translate-y-1/2"
      />
    </li>
  );
}

/**
 * The file name, truncated before its extension so ".mp4" stays readable.
 * Assistive tech gets the plain name (the split would read "name .mp4").
 *
 * @param narrowExt Drop the extension while the library is narrow (phone
 *   cards), where the name itself needs every pixel.
 */
function ProjectName({
  id,
  name,
  className,
  narrowExt = false,
}: {
  id: string;
  name: string;
  className: string;
  narrowExt?: boolean;
}) {
  const { base, ext } = splitExtension(name);
  return (
    <>
      <span id={id} className="sr-only">
        {name}
      </span>
      <span aria-hidden className={`flex min-w-0 ${className}`}>
        <span className="truncate">{base}</span>
        {ext && (
          <span
            className={`shrink-0 text-zinc-400 dark:text-zinc-500 ${narrowExt ? "hidden @md:inline" : ""}`}
          >
            {ext}
          </span>
        )}
      </span>
    </>
  );
}

/** Poster frame, or a placeholder: a stand-in waveform for audio, a film icon otherwise. */
function ProjectThumb({ project, compact = false }: { project: ProjectMeta; compact?: boolean }) {
  if (project.thumbnail) {
    return (
      <Image
        src={project.thumbnail}
        alt=""
        fill
        unoptimized
        draggable={false}
        className="pointer-events-none select-none object-cover transition-[opacity,scale] duration-300 ease-out starting:opacity-0 motion-safe:group-hover/item:scale-[1.03]"
      />
    );
  }
  const audio = project.mediaKind === "audio";
  const Icon = audio ? AudioLines : Film;
  return (
    <span
      aria-hidden
      className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-zinc-100 to-zinc-200/80 dark:from-zinc-800 dark:to-zinc-900"
    >
      {audio && !compact ? (
        <PlaceholderWaveform seed={project.id} />
      ) : (
        <Icon size={compact ? 15 : 22} className="text-zinc-400/80 dark:text-zinc-600" />
      )}
    </span>
  );
}

function PlaceholderWaveform({ seed }: { seed: string }) {
  const bars = useMemo(() => placeholderWaveform(seed, 36), [seed]);
  return (
    <span className="flex h-[44%] w-[72%] items-center justify-between">
      {bars.map((height, i) => (
        <span
          key={i}
          className="w-[2px] rounded-full bg-zinc-300 dark:bg-zinc-600"
          style={{ height: `${Math.round(height * 100)}%` }}
        />
      ))}
    </span>
  );
}

function BusyOverlay({ compact = false }: { compact?: boolean }) {
  return (
    <span className="absolute inset-0 flex items-center justify-center bg-zinc-950/40 backdrop-blur-[1px]">
      <Loader2 size={compact ? 14 : 20} className="animate-spin text-white" />
    </span>
  );
}

function MoreButton({
  projectId,
  label,
  expanded,
  menuId,
  onMenu,
  className,
}: {
  projectId: string;
  label: string;
  expanded: boolean;
  menuId: string;
  onMenu: (trigger: HTMLElement) => void;
  className: string;
}) {
  return (
    <button
      type="button"
      data-menu-id={projectId}
      aria-label={label}
      title={label}
      aria-haspopup="menu"
      aria-expanded={expanded}
      aria-controls={expanded ? menuId : undefined}
      onClick={(e) => onMenu(e.currentTarget)}
      className={`${className} flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 aria-expanded:bg-zinc-100 aria-expanded:text-zinc-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 dark:aria-expanded:bg-zinc-800 dark:aria-expanded:text-zinc-200 ${FOCUS_RING}`}
    >
      <Ellipsis size={16} />
    </button>
  );
}

function MenuItem({
  icon: Icon,
  danger = false,
  disabled = false,
  onSelect,
  children,
}: {
  icon: LucideIcon;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onSelect}
      className={`flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        danger
          ? "text-red-600 hover:bg-red-50 focus-visible:bg-red-50 focus-visible:text-red-700 dark:text-red-400 dark:hover:bg-red-950/40 dark:focus-visible:bg-red-950/50 dark:focus-visible:text-red-300"
          : "text-zinc-700 hover:bg-zinc-50 focus-visible:bg-zinc-100 focus-visible:text-zinc-950 dark:text-zinc-300 dark:hover:bg-zinc-800/80 dark:focus-visible:bg-zinc-800 dark:focus-visible:text-zinc-50"
      }`}
    >
      <Icon
        size={14}
        aria-hidden
        className={`shrink-0 ${danger ? "" : "text-zinc-400 dark:text-zinc-500"}`}
      />
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}

function ViewButton({
  label,
  icon: Icon,
  selected,
  onSelect,
}: {
  label: string;
  icon: LucideIcon;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={label}
      title={label}
      onClick={onSelect}
      className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-md transition ${FOCUS_RING} ${
        selected
          ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      }`}
    >
      <Icon size={14} />
    </button>
  );
}

/** A one-line note above the list: neutral and dismissible, or a standing warning. */
function Callout({
  icon: Icon,
  tone = "info",
  dismissLabel,
  onDismiss,
  children,
}: {
  icon: LucideIcon;
  tone?: "info" | "warning";
  dismissLabel?: string;
  onDismiss?: () => void;
  children: ReactNode;
}) {
  const warning = tone === "warning";
  return (
    <div
      role="status"
      className={`flex items-start gap-2.5 rounded-xl border py-2.5 pl-3 text-[12.5px] leading-relaxed transition-opacity duration-300 ease-out starting:opacity-0 ${
        onDismiss ? "pr-1.5" : "pr-3.5"
      } ${
        warning
          ? "border-amber-200/80 bg-amber-50/70 text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/[0.06] dark:text-amber-200"
          : "border-zinc-200 bg-white text-zinc-700 shadow-xs shadow-zinc-900/[0.03] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:shadow-none"
      }`}
    >
      <Icon
        size={15}
        aria-hidden
        className={`mt-[3px] shrink-0 ${
          warning ? "text-amber-600 dark:text-amber-400" : "text-zinc-400 dark:text-zinc-500"
        }`}
      />
      <p className="min-w-0 flex-1 break-words">{children}</p>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          title={dismissLabel}
          className={`-my-1 flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 ${FOCUS_RING}`}
        >
          <X size={13} aria-hidden />
        </button>
      )}
    </div>
  );
}

function EmptyState({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-xl border border-zinc-200/80 bg-white/60 px-6 py-9 text-center dark:border-zinc-800 dark:bg-zinc-900/40">
      <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-zinc-100 text-zinc-400 dark:bg-zinc-800 dark:text-zinc-500">
        <Icon size={18} aria-hidden />
      </span>
      {children}
    </div>
  );
}
