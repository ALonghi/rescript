"use client";

import { useId, useState } from "react";
import { AppWindow, CloudOff, ExternalLink, Loader2 } from "lucide-react";
import Popover, { PopoverContent, PopoverTrigger } from "./Popover";
import { useI18n } from "./I18nProvider";
import { flushProjectAutosave } from "@/lib/autosave";
import { isElectron } from "@/lib/platform";
import { openProjectInNewWindow } from "@/lib/projectNavigation";
import type { SaveError } from "@/lib/projects";
import { useEditorStore } from "@/lib/store";

/**
 * "Not saved", next to the project name in the editor's top bar, for as long
 * as the open project's latest save has failed — its newest edits then exist
 * only in this window. Opens an explanation with a retry. When storage is
 * full it also offers the project library in another window / tab, where
 * deleting projects frees space without leaving (and losing) this one.
 *
 * Autosave keeps retrying on every edit, so the indicator also clears by
 * itself once a save goes through.
 */
export default function SaveStatus() {
  const { t } = useI18n();
  const saveError = useEditorStore((s) => s.saveError);
  return (
    <>
      <span className="sr-only" role="status">
        {saveError ? t("save.failedTitle") : ""}
      </span>
      {saveError && <NotSaved error={saveError} />}
    </>
  );
}

/** Mounted only while saving fails, so its open state starts fresh each time. */
function NotSaved({ error }: { error: SaveError }) {
  const { t } = useI18n();
  const uid = useId();
  const panelId = `${uid}-panel`;
  const titleId = `${uid}-title`;
  const [open, setOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const retry = async () => {
    setRetrying(true);
    try {
      // On success the store clears the error and this unmounts.
      await flushProjectAutosave();
    } finally {
      setRetrying(false);
    }
  };

  const quota = error === "quota";
  const ManageIcon = isElectron ? AppWindow : ExternalLink;

  return (
    <Popover open={open} onOpenChange={setOpen} placement="bottom" backdrop>
      <div className="relative z-30 flex shrink-0">
        <PopoverTrigger>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={t("save.notSaved")}
            title={t("save.failedTitle")}
            onClick={() => setOpen((v) => !v)}
            className="app-no-drag flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-amber-50 px-2 text-[12px] font-medium text-amber-800 ring-1 ring-inset ring-amber-600/20 transition-colors hover:bg-amber-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500 aria-expanded:bg-amber-100 sm:px-2.5 dark:bg-amber-400/10 dark:text-amber-300 dark:ring-amber-400/25 dark:hover:bg-amber-400/15 dark:aria-expanded:bg-amber-400/15"
          >
            <CloudOff size={13} aria-hidden className="shrink-0" />
            <span className="hidden whitespace-nowrap sm:inline">{t("save.notSaved")}</span>
          </button>
        </PopoverTrigger>

        <PopoverContent
          id={panelId}
          role="dialog"
          aria-labelledby={titleId}
          className="z-40 w-[19rem] max-w-[calc(100vw-1rem)] overflow-hidden"
        >
          <div className="p-3.5">
            <div className="flex items-start gap-2.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-50 text-amber-600 dark:bg-amber-400/10 dark:text-amber-400">
                <CloudOff size={14} aria-hidden />
              </span>
              <div className="min-w-0 pt-0.5">
                <p
                  id={titleId}
                  className="text-[13px] font-semibold leading-snug text-zinc-900 dark:text-zinc-50"
                >
                  {t("save.failedTitle")}
                </p>
                <p className="mt-1 text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  {t(quota ? "save.failedQuota" : "save.failedUnknown")}
                </p>
              </div>
            </div>
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => void retry()}
                disabled={retrying}
                aria-busy={retrying || undefined}
                className="flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 disabled:cursor-default disabled:opacity-70 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 dark:focus-visible:outline-zinc-400"
              >
                {retrying && <Loader2 size={12} aria-hidden className="animate-spin" />}
                {retrying ? t("switcher.saving") : t("common.retry")}
              </button>
            </div>
          </div>
          {quota && (
            // Freeing space means deleting other projects, which happens on the
            // projects home — reached here without leaving this unsaved one.
            <div className="border-t border-zinc-100 p-1.5 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  openProjectInNewWindow();
                }}
                className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-zinc-700 outline-none transition-colors hover:bg-zinc-100/70 focus-visible:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70 dark:focus-visible:bg-zinc-800"
              >
                <ManageIcon size={14} aria-hidden className="shrink-0 text-zinc-400 dark:text-zinc-500" />
                <span className="min-w-0 flex-1">
                  {t(isElectron ? "save.manageProjectsWindow" : "save.manageProjectsTab")}
                </span>
              </button>
            </div>
          )}
        </PopoverContent>
      </div>
    </Popover>
  );
}
