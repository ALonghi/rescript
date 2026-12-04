"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Download } from "lucide-react";
import { AAF_MAX_CLIPS, AAF_MAX_FILLERS, aafComponents } from "@/lib/aaf/patchAaf";
import type { Chapter } from "@/lib/chapters";
import type { FrameRate, HeldRange } from "@/lib/exportArgs";
import { en } from "@/lib/i18n/messages/en";
import {
  aafItems,
  downloadTimelineExport,
  TIMELINE_FORMATS,
  TIMELINE_FRAME_RATES,
  type TimelineExportFormat,
  type TimelineFrameRate,
} from "@/lib/serializeTimeline";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { TIMELINE_CARRIES_KEY, TIMELINE_HELP_KEY } from "./options";

/** The edit and the project, as the timeline export needs them. */
export interface TimelineTabProject {
  videoFile: File | null;
  baseName: string;
  /** Kept ranges in play order, with their holds and speed. */
  keeps: HeldRange[];
  duration: number;
  isAudioProject: boolean;
  hasAudioTrack: boolean;
  /** The source's own frame rate, when known. */
  sourceFrameRate: FrameRate | null;
  /** The edit's chapters, written as markers. */
  chapters: Chapter[];
}

const SELECT_ARROW =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2371717a' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E\")";

/**
 * The Export dialog's timeline tab: the editing app to hand the edit to, the
 * frame rate when its format needs one, and the download — the edit's clips
 * at their speed, its pauses as gaps and its markers. The format is the
 * dialog's (`format`, `onFormat`): whether it writes markers decides the
 * chapters count it shows. Reports whether a download is being prepared
 * (`onBusy`), so the dialog stays open for it.
 */
export default function TimelineTab({
  project,
  format,
  onFormat,
  errorLine,
  onError,
  onBusy,
}: {
  project: TimelineTabProject;
  format: TimelineExportFormat;
  onFormat: (format: TimelineExportFormat) => void;
  errorLine: ReactNode;
  onError: (message: string | null) => void;
  onBusy: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const { videoFile, baseName, keeps, duration, isAudioProject, hasAudioTrack, sourceFrameRate, chapters } = project;
  const [frameRate, setFrameRate] = useState<TimelineFrameRate>("30");
  const [busy, setBusy] = useState(false);
  useEffect(() => onBusy(busy), [busy, onBusy]);
  const meta = TIMELINE_FORMATS.find((f) => f.value === format);
  // What the AAF writer would make of the edit (the same `aafItems`): a clip per range, a Filler per run of
  // pauses, and one where a slowed clip's source runs out before its place does.
  const aaf = useMemo(() => (format === "aaf" ? aafComponents(aafItems(keeps, duration, frameRate)) : null), [format, keeps, duration, frameRate]);
  const aafOverCap = !!aaf && (aaf.overClips || aaf.overFillers);
  const showFrameRate = (meta?.needsFrameRate ?? true) || (format === "blender" && !isAudioProject && !sourceFrameRate);

  const exportTimeline = useCallback(async () => {
    if (!videoFile) return;
    setBusy(true);
    onError(null);
    try {
      const videoEl = useEditorStore.getState().videoEl;
      const video = videoEl && "videoWidth" in videoEl ? (videoEl as HTMLVideoElement) : null;
      await downloadTimelineExport(format, {
        keepRanges: keeps,
        duration,
        mediaFileName: videoFile.name,
        projectName: baseName,
        frameRate,
        withVideo: !isAudioProject,
        withAudio: hasAudioTrack,
        width: video?.videoWidth || 1920,
        height: video?.videoHeight || 1080,
        sourceFrameRate,
        markers: chapters.map((c) => ({ start: c.start, name: c.title })),
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : en["error.timelineExport"]);
    } finally {
      setBusy(false);
    }
  }, [videoFile, keeps, duration, format, frameRate, baseName, isAudioProject, hasAudioTrack, sourceFrameRate, chapters, onError]);

  return (
    <>
      <div className="mb-5 space-y-4">
        <div>
          <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">{t("export.nle")}</p>
          <select
            value={format}
            disabled={busy}
            onChange={(e) => onFormat(e.target.value as TimelineExportFormat)}
            aria-label={t("export.nle")}
            className="h-10 w-full appearance-none rounded-lg border border-zinc-200 bg-white bg-[length:12px] bg-[right_0.75rem_center] bg-no-repeat px-3 pr-9 text-sm text-zinc-900 outline-none transition focus:border-zinc-400 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50 dark:focus:border-zinc-500"
            style={{ backgroundImage: SELECT_ARROW }}
          >
            {TIMELINE_FORMATS.map(({ value, label, ext }) => (
              <option key={value} value={value}>
                {label} (.{ext})
              </option>
            ))}
          </select>
        </div>
        {showFrameRate && (
          <div>
            <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">{t("export.frameRate")}</p>
            <div className="grid grid-cols-4 gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800" role="radiogroup" aria-label={t("export.frameRate")}>
              {TIMELINE_FRAME_RATES.map((opt) => {
                const selected = frameRate === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={busy}
                    onClick={() => setFrameRate(opt.value)}
                    className={`flex h-8 items-center justify-center rounded-md px-1 text-[11px] font-medium tabular-nums transition disabled:opacity-40 ${
                      selected
                        ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
                        : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          {t("export.timelineHelp")} {t(TIMELINE_HELP_KEY[format])} {t(TIMELINE_CARRIES_KEY[format])}
        </p>
        {aaf && aafOverCap && (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
            {aaf.overClips
              ? t("export.aafOverCap", { count: aaf.clips, max: AAF_MAX_CLIPS })
              : t("export.aafOverPauses", { count: aaf.fillers, max: AAF_MAX_FILLERS })}
          </p>
        )}
      </div>
      {errorLine}
      <button
        onClick={exportTimeline}
        disabled={busy || !videoFile || aafOverCap}
        className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 text-sm font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
      >
        <Download size={15} />
        {busy ? t("export.preparing") : t("export.downloadFormat", { format: meta?.ext ?? "xml" })}
      </button>
    </>
  );
}
