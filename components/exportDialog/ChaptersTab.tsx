"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, Copy, Download } from "lucide-react";
import { webvttChapters, youtubeChapters, youtubeChaptersValid, type Chapter } from "@/lib/chapters";
import { downloadTimelineBlob } from "@/lib/serializeTimeline";
import { useI18n } from "../I18nProvider";

/** How long "Copied" shows after a copy. */
const COPIED_MS = 1600;

/**
 * The Export dialog's chapters tab: the edit's markers as chapters — listed
 * as YouTube reads them from a description (00:00 first), copied as that
 * list, or downloaded as a WebVTT chapters track. (Rendered video and audio
 * carry them already.) Says so when YouTube wouldn't take the list.
 */
export default function ChaptersTab({
  chapters,
  editedDuration,
  baseName,
  errorLine,
  onError,
}: {
  chapters: Chapter[];
  editedDuration: number;
  baseName: string;
  errorLine: ReactNode;
  onError: (message: string | null) => void;
}) {
  const { t } = useI18n();
  const list = useMemo(() => youtubeChapters(chapters, editedDuration, t("chapters.intro")), [chapters, editedDuration, t]);
  const valid = youtubeChaptersValid(chapters, editedDuration);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(list);
      onError(null);
      setCopied(true);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <>
      <ol className="mb-3 max-h-60 overflow-y-auto overscroll-contain rounded-xl bg-zinc-50 p-1 dark:bg-zinc-800/60" aria-label={t("export.chapters")}>
        {list.split("\n").map((line, i) => {
          const space = line.indexOf(" ");
          return (
            <li key={i} className="flex items-baseline gap-3 rounded-lg px-2.5 py-1.5 text-sm">
              <span className="w-14 shrink-0 font-mono text-xs tabular-nums text-zinc-400 dark:text-zinc-500">{line.slice(0, space)}</span>
              <span className="min-w-0 truncate text-zinc-800 dark:text-zinc-100">{line.slice(space + 1)}</span>
            </li>
          );
        })}
      </ol>
      {!valid && <p className="mb-4 text-xs text-amber-700 dark:text-amber-400">{t("export.youtubeRules")}</p>}
      {errorLine}
      <div className="mt-4 grid grid-cols-2 gap-2">
        <button
          data-autofocus
          onClick={() => void copy()}
          className="flex h-10 items-center justify-center gap-2 rounded-xl bg-zinc-900 px-3 text-sm font-medium text-white transition hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
        >
          {copied ? <Check size={15} className="shrink-0" /> : <Copy size={15} className="shrink-0" />}
          <span className="truncate" aria-live="polite">
            {copied ? t("export.copied") : t("export.copyYouTube")}
          </span>
        </button>
        <button
          onClick={() => downloadTimelineBlob(webvttChapters(chapters, editedDuration), `${baseName}.chapters.vtt`, "text/vtt")}
          className="flex h-10 items-center justify-center gap-2 rounded-xl px-3 text-sm font-medium text-zinc-700 ring-1 ring-zinc-200 transition ring-inset hover:bg-zinc-50 dark:text-zinc-200 dark:ring-zinc-700 dark:hover:bg-zinc-800"
        >
          <Download size={15} className="shrink-0" />
          <span className="truncate">{t("export.downloadVtt")}</span>
        </button>
      </div>
    </>
  );
}
