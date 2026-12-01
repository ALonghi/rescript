"use client";

import type { RefObject } from "react";
import {
  ArrowDownUp,
  ChevronDown,
  FolderInput,
  LayoutGrid,
  List,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { PROJECT_SORTS, type ProjectSort, type ProjectView } from "@/lib/projectLibrary";
import { pickProjectBundle } from "@/lib/projectBundle";
import { useI18n } from "./I18nProvider";

/** Keyboard focus outline shared by the project library's controls. */
export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 dark:focus-visible:outline-zinc-400";

/**
 * The project library's toolbar: search, sort and grid / list view (once
 * there are projects), and importing a .rescript file as a new project
 * (always; the picked file goes to `onImport`, ProjectBundleDialog does the
 * work).
 */
export default function ProjectLibraryToolbar({
  hasProjects,
  searchRef,
  query,
  onQueryChange: updateQuery,
  sort,
  sortLabels,
  onSortChange: chooseSort,
  view,
  onViewChange: chooseView,
  onImport,
}: {
  hasProjects: boolean;
  searchRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange: (query: string) => void;
  sort: ProjectSort;
  sortLabels: Record<ProjectSort, string>;
  onSortChange: (sort: ProjectSort) => void;
  view: ProjectView;
  onViewChange: (view: ProjectView) => void;
  onImport: (file: File) => void;
}) {
  const { t } = useI18n();
  return (
    <div className={`flex items-center gap-2 ${hasProjects ? "w-full @xl:w-auto" : ""}`}>
      {hasProjects && (
        <>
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
        </>
      )}

      {/* With projects, it shares the row with search on phones: icon only there. */}
      <button
        type="button"
        onClick={() => pickProjectBundle(onImport)}
        aria-label={t("bundle.importProject")}
        title={t("bundle.importProject")}
        className={`flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2 text-[13px] text-zinc-700 shadow-xs shadow-zinc-900/[0.03] transition hover:border-zinc-300 hover:bg-zinc-50 @md:px-2.5 dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-200 dark:shadow-none dark:hover:border-zinc-600 dark:hover:bg-zinc-800 ${FOCUS_RING}`}
      >
        <FolderInput size={14} aria-hidden className="text-zinc-400 dark:text-zinc-500" />
        <span
          aria-hidden
          className={`whitespace-nowrap ${hasProjects ? "hidden @md:inline" : ""}`}
        >
          {t("bundle.import")}
        </span>
      </button>
    </div>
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
