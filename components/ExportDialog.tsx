"use client";

import { useCallback, useMemo, useState } from "react";
import {
  Clapperboard,
  Download,
  FileText,
  Film,
  FolderOpen,
  ListOrdered,
  Music,
} from "lucide-react";
import { useEditorStore, type ExportResult } from "@/lib/store";
import { reportError } from "@/lib/sentry";
import { formatTime } from "@/lib/edits";
import { chaptersFromStart } from "@/lib/chapters";
import { selectChapters, selectEditPlan } from "@/lib/editPlan";
import {
  defaultExportResolution,
  type AudioExportFormat,
  type VideoExportFormat,
  type VideoExportResolution,
} from "@/lib/exportArgs";
import { AUDIO_FORMATS, VIDEO_FORMATS, VIDEO_RESOLUTIONS } from "./exportDialog/options";
import CaptionOptions, { useClearRenderOnCaptionChange } from "./exportDialog/CaptionOptions";
import AudioOptions, { useClearRenderOnAudioChange } from "./exportDialog/AudioOptions";
import {
  exportBaseName,
  exportView,
  mediaExportFileName,
  resolveExportTab,
  writesChapters,
  type ExportTab,
} from "./exportDialog/exportRules";
import type { TimelineExportFormat } from "@/lib/serializeTimeline";
import OptionGroup from "./exportDialog/OptionGroup";
import ChaptersTab from "./exportDialog/ChaptersTab";
import TimelineTab from "./exportDialog/TimelineTab";
import TranscriptTab from "./exportDialog/TranscriptTab";
import { exportAudioRequestWithCleanup } from "@/lib/audio/cleanupDerived";
import { activeMediaEngine, exportMedia, type MediaEngine } from "@/lib/mediaEngine";
import { measuredExportCaptions } from "@/lib/captionMeasure";
import {
  discardNativeExport,
  revealNativeExport,
  saveNativeExport,
} from "@/lib/nativeMedia";
import { pictureEndFor, videoFrameRateFor } from "@/lib/media";
import { useCutRanges } from "@/hooks/useCutRanges";
import { useI18n } from "./I18nProvider";
import ModalDialog from "./ModalDialog";
import { localizeRuntimeMessage } from "@/lib/i18n";
import { en } from "@/lib/i18n/messages/en";

/** "Show in Finder" / "Show in Explorer" / "Show in folder", by desktop OS. */
export function revealLabelKey():
  | "export.showInFinder"
  | "export.showInExplorer"
  | "export.showInFolder" {
  const platform =
    typeof window === "undefined" ? undefined : window.rescriptDesktop?.platform;
  if (platform === "darwin") return "export.showInFinder";
  if (platform === "win32") return "export.showInExplorer";
  return "export.showInFolder";
}

export default function ExportDialog() {
  const { t } = useI18n();
  const open = useEditorStore((s) => s.exportOpen);
  const setOpen = useEditorStore((s) => s.setExportOpen);
  const videoFile = useEditorStore((s) => s.videoFile);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const duration = useEditorStore((s) => s.duration);
  const words = useEditorStore((s) => s.words);
  const hasAudioTrack = useEditorStore((s) => s.hasAudio);
  const status = useEditorStore((s) => s.status);
  const setStatus = useEditorStore((s) => s.setStatus);
  const exportResult = useEditorStore((s) => s.exportResult);
  const setExportResult = useEditorStore((s) => s.setExportResult);

  const isAudioProject = mediaKind === "audio";
  const [tab, setTab] = useState<ExportTab>("video");
  const [videoFormat, setVideoFormat] = useState<VideoExportFormat>("mp4");
  // null until the user picks one: then the default follows the source, 1080p
  // for anything bigger (4K renders ~3.7× slower) and the source size otherwise.
  const [pickedResolution, setResolution] = useState<VideoExportResolution | null>(null);
  const videoEl = useEditorStore((s) => s.videoEl);
  const sourceVideo = videoEl && "videoWidth" in videoEl ? (videoEl as HTMLVideoElement) : null;
  const resolution =
    pickedResolution ??
    defaultExportResolution(sourceVideo?.videoWidth ?? 0, sourceVideo?.videoHeight ?? 0);
  const [audioFormat, setAudioFormat] = useState<AudioExportFormat>("m4a");
  // The timeline tab's format: here, as whether it writes markers decides the Chapters count above the tabs.
  const [timelineFormat, setTimelineFormat] = useState<TimelineExportFormat>("resolve");
  const [timelineBusy, setTimelineBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** Engine of the current / last render — native renders say so in the copy. */
  const [renderEngine, setRenderEngine] = useState<MediaEngine | null>(null);
  const [saving, setSaving] = useState(false);

  const cuts = useCutRanges();
  // Kept ranges with the pauses held around them, and the edit's length.
  const { ranges: keeps, editedDuration } = useEditorStore(selectEditPlan);
  const sourceFrameRate = videoFile ? videoFrameRateFor(videoFile) : null;
  const pictureEnd = videoFile ? pictureEndFor(videoFile) : null;
  const exporting = status === "exporting";
  const dialogBusy = exporting || timelineBusy || saving;
  const hasWords = words.length > 0;
  // The markers as chapters: written into rendered media and interchange files, or exported on their own.
  const markers = useEditorStore((s) => s.markers);
  const chapters = useMemo(
    () => selectChapters(useEditorStore.getState(), (n) => t("chapters.untitled", { n })),
    // The plan's ranges change with every edit that moves where a marker plays.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [markers, keeps, t]
  );
  const hasChapters = chapters.length > 0;
  // Rendered media's chapters start at 0:00 (an intro when no marker is there).
  const mediaChapters = useMemo(() => chaptersFromStart(chapters, t("chapters.intro")), [chapters, t]);

  // Fall back when the remembered tab isn't valid for this project.
  const activeTab = resolveExportTab(tab, { isAudioProject, hasAudioTrack, hasWords, hasChapters });
  const baseName = exportBaseName(videoFile?.name);
  const mediaFileName = mediaExportFileName(baseName, activeTab, { video: videoFormat, audio: audioFormat });

  const clearMediaExport = useCallback(() => {
    setExportResult(null);
    setProgress(0);
  }, [setExportResult]);
  useClearRenderOnCaptionChange(activeTab === "video", clearMediaExport);
  useClearRenderOnAudioChange(activeTab === "video" || activeTab === "audio", clearMediaExport);

  // Store updates (clearing the render) stay out of state updaters, which
  // React runs while rendering.
  const selectTab = useCallback(
    (next: ExportTab) => {
      if (next === tab) return;
      clearMediaExport();
      setError(null);
      setTab(next);
    },
    [tab, clearMediaExport]
  );

  const setVideoFormatOption = useCallback(
    (value: VideoExportFormat) => {
      if (value === videoFormat) return;
      clearMediaExport();
      setVideoFormat(value);
    },
    [videoFormat, clearMediaExport]
  );

  const setResolutionOption = useCallback(
    (value: VideoExportResolution) => {
      if (value === resolution) return;
      clearMediaExport();
      setResolution(value);
    },
    [resolution, clearMediaExport]
  );

  const setAudioFormatOption = useCallback(
    (value: AudioExportFormat) => {
      if (value === audioFormat) return;
      clearMediaExport();
      setAudioFormat(value);
    },
    [audioFormat, clearMediaExport]
  );

  const startMediaExport = useCallback(async () => {
    if (!videoFile) return;
    if (activeTab === "video" && isAudioProject) return;
    if (activeTab === "audio" && !hasAudioTrack) return;

    setError(null);
    setProgress(0);
    // Free the previous render (a temp file on desktop) before making another.
    setExportResult(null);
    setStatus("exporting");
    // Closing the window mid-render swaps the project out from under us; a
    // result (or failure) that lands afterwards belongs to nothing on screen.
    const stillCurrent = () => useEditorStore.getState().videoFile === videoFile;
    try {
      setRenderEngine(await activeMediaEngine());
      const captions =
        activeTab === "video" ? await measuredExportCaptions(useEditorStore.getState(), cuts, sourceVideo) : null;
      // Leveling, selection volume and the loudness target, as the preview plays them.
      const audio = exportAudioRequestWithCleanup(useEditorStore.getState());
      const result = await exportMedia(
        videoFile,
        keeps,
        editedDuration,
        setProgress,
        activeTab === "audio"
          ? { kind: "audio", format: audioFormat, audio, chapters: mediaChapters }
          : { kind: "video", withAudio: hasAudioTrack, format: videoFormat, resolution, duration, captions, audio, chapters: mediaChapters }
      );
      setRenderEngine(result.engine);
      if (!stillCurrent()) {
        if (result.engine === "native") discardNativeExport(result.outputId);
        return;
      }
      const next: ExportResult =
        result.engine === "native"
          ? { kind: "file", outputId: result.outputId, size: result.size }
          : { kind: "blob", url: URL.createObjectURL(result.blob) };
      setExportResult(next);
    } catch (err) {
      if (!stillCurrent()) return;
      // The message we show is friendly and lossy — "Export failed while
      // rendering the video" says nothing about which of ffmpeg's failure modes
      // it was. Send the original so the export path is visible in Sentry at
      // all; until now only the crashes that escaped this catch were.
      reportError(err, `export-${activeTab}`);
      setError(err instanceof Error ? err.message : en["error.export"]);
    } finally {
      if (stillCurrent()) setStatus("ready");
    }
  }, [
    videoFile,
    activeTab,
    isAudioProject,
    hasAudioTrack,
    duration,
    cuts,
    keeps,
    editedDuration,
    audioFormat,
    videoFormat,
    resolution,
    sourceVideo,
    mediaChapters,
    setStatus,
    setExportResult,
  ]);

  /** Desktop: native Save dialog, then move the render to where the user chose. */
  const saveFileExport = useCallback(async () => {
    const current = useEditorStore.getState().exportResult;
    if (current?.kind !== "file") return;
    setSaving(true);
    setError(null);
    try {
      const savedName = await saveNativeExport(
        current.outputId,
        mediaFileName,
        t("export.saveDialogTitle")
      );
      if (savedName && useEditorStore.getState().exportResult === current) {
        setExportResult({ ...current, savedName });
      }
    } catch (err) {
      reportError(err, "export-save");
      setError(err instanceof Error ? err.message : en["error.exportSave"]);
    } finally {
      setSaving(false);
    }
  }, [mediaFileName, setExportResult, t]);

  if (!open) return null;

  const tabs: {
    id: ExportTab;
    label: string;
    icon: typeof Film;
    disabled?: boolean;
    title?: string;
  }[] = [
    {
      id: "video",
      label: t("export.video"),
      icon: Film,
      disabled: isAudioProject,
      title: isAudioProject
        ? t("export.videoUnavailable")
        : undefined,
    },
    {
      id: "audio",
      label: t("export.audio"),
      icon: Music,
      disabled: !hasAudioTrack,
      title: !hasAudioTrack ? t("export.noAudio") : undefined,
    },
    {
      id: "transcript",
      label: t("export.transcript"),
      icon: FileText,
      disabled: !hasWords,
      title: !hasWords ? t("export.noWordsFirst") : undefined,
    },
    {
      id: "timeline",
      label: t("export.timeline"),
      icon: Clapperboard,
      title: t("export.timelineTitle"),
    },
    {
      id: "chapters",
      label: t("export.chapters"),
      icon: ListOrdered,
      disabled: !hasChapters,
      title: !hasChapters ? t("export.noMarkers") : undefined,
    },
  ];
  const errorLine = error && (
    <p className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600 dark:border-red-900/30 dark:bg-red-950/30 dark:text-red-900">
      {localizeRuntimeMessage(error, t)}
    </p>
  );
  const carriesChapters = hasChapters && writesChapters(activeTab, { audio: audioFormat, timeline: timelineFormat });

  return (
    <ModalDialog
      title={t("export.title")}
      onDismiss={() => setOpen(false)}
      dismissible={!dialogBusy}
      focusKey={exportView({ exporting, hasResult: exportResult != null })}
      size="lg"
    >
        <div
          className="mb-5 grid grid-cols-5 gap-0.5 rounded-xl bg-zinc-100 p-0.5 dark:bg-zinc-800"
          role="tablist"
          aria-label={t("export.type")}
        >
          {tabs.map(({ id, label, icon: Icon, disabled, title }) => {
            const selected = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={selected}
                disabled={disabled || dialogBusy}
                title={title}
                onClick={() => selectTab(id)}
                className={`flex h-9 items-center justify-center gap-1.5 rounded-[0.625rem] text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  selected
                    ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
                    : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                <Icon size={13} className="shrink-0 opacity-70" />
                <span className="hidden sm:inline">{label}</span>
              </button>
            );
          })}
        </div>

        {(activeTab === "video" ||
          activeTab === "audio" ||
          activeTab === "timeline") && (
          <div className={`mb-5 grid gap-2 text-center ${carriesChapters ? "grid-cols-4" : "grid-cols-3"}`}>
            <Stat label={t("export.statOriginal")} value={formatTime(duration)} />
            <Stat label={t("export.statCuts")} value={String(cuts.length)} />
            {carriesChapters && <Stat label={t("export.chapters")} value={String(chapters.length)} />}
            <Stat label={t("export.statEdited")} value={formatTime(editedDuration)} accent />
          </div>
        )}

        {activeTab === "video" && (
          <div className="mb-5 space-y-4">
            <OptionGroup
              label={t("export.format")}
              value={videoFormat}
              options={VIDEO_FORMATS}
              disabled={exporting}
              onChange={setVideoFormatOption}
            />
            <OptionGroup
              label={t("export.resolution")}
              value={resolution}
              options={VIDEO_RESOLUTIONS.map((option) =>
                option.value === "original"
                  ? { ...option, label: t("export.original") }
                  : option
              )}
              disabled={exporting}
              onChange={setResolutionOption}
            />
            <CaptionOptions disabled={exporting} />
            {hasAudioTrack && <AudioOptions disabled={exporting} />}
          </div>
        )}

        {activeTab === "audio" && (
          <div className="mb-5 space-y-4">
            <OptionGroup
              label={t("export.format")}
              value={audioFormat}
              options={AUDIO_FORMATS}
              disabled={exporting}
              onChange={setAudioFormatOption}
            />
            <AudioOptions disabled={exporting} />
          </div>
        )}

        {activeTab === "transcript" && (
          <TranscriptTab baseName={baseName} hasWords={hasWords} errorLine={errorLine} onError={setError} />
        )}

        {activeTab === "timeline" && (
          <TimelineTab
            project={{
              videoFile,
              baseName,
              keeps,
              duration,
              pictureEnd,
              isAudioProject,
              hasAudioTrack,
              sourceFrameRate,
              chapters,
            }}
            format={timelineFormat}
            onFormat={setTimelineFormat}
            errorLine={errorLine}
            onError={setError}
            onBusy={setTimelineBusy}
          />
        )}

        {activeTab === "chapters" && (
          <ChaptersTab chapters={chapters} editedDuration={editedDuration} baseName={baseName} errorLine={errorLine} onError={setError} />
        )}

        {(activeTab === "video" || activeTab === "audio") && errorLine}

        {(activeTab === "video" || activeTab === "audio") &&
          (exporting ? (
            <div>
              <div className="mb-2 flex items-center justify-between text-sm">
                <span className="font-medium text-zinc-700 dark:text-zinc-200">
                  {t(renderEngine === "native" ? "export.renderingNative" : "export.rendering")}
                </span>
                <span className="tabular-nums text-zinc-400 dark:text-zinc-500">
                  {Math.round(progress * 100)}%
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                <div
                  className="h-full rounded-full bg-neutral-500 transition-[width] duration-300 dark:bg-neutral-400"
                  style={{ width: `${progress * 100}%` }}
                />
              </div>
              <p className="mt-3 text-xs text-zinc-400 dark:text-zinc-500">
                {t(
                  renderEngine === "native"
                    ? "export.encodingHelpNative"
                    : "export.encodingHelp"
                )}
              </p>
            </div>
          ) : exportResult?.kind === "blob" ? (
            <div className="flex flex-col gap-2">
              <a
                data-autofocus
                href={exportResult.url}
                download={mediaFileName}
                className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 dark:bg-neutral-500 dark:hover:bg-neutral-400"
              >
                <Download size={15} className="shrink-0" />
                <span className="truncate">{t("export.downloadFile", { name: mediaFileName })}</span>
              </a>
              <button
                onClick={startMediaExport}
                className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                {t("export.reexport")}
              </button>
            </div>
          ) : exportResult?.kind === "file" ? (
            <div className="flex flex-col gap-2">
              {exportResult.savedName ? (
                <>
                  <p className="truncate text-center text-xs text-zinc-500 dark:text-zinc-400">
                    {t("export.savedAs", { name: exportResult.savedName })}
                  </p>
                  <button
                    data-autofocus
                    onClick={() => void revealNativeExport(exportResult.outputId)}
                    className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 dark:bg-neutral-500 dark:hover:bg-neutral-400"
                  >
                    <FolderOpen size={15} className="shrink-0" />
                    <span className="truncate">{t(revealLabelKey())}</span>
                  </button>
                  <button
                    onClick={saveFileExport}
                    disabled={saving}
                    className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-800"
                  >
                    {saving
                      ? t("export.saving")
                      : t("export.saveFile", { name: mediaFileName })}
                  </button>
                </>
              ) : (
                <button
                  data-autofocus
                  onClick={saveFileExport}
                  disabled={saving}
                  className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 disabled:opacity-60 dark:bg-neutral-500 dark:hover:bg-neutral-400"
                >
                  <Download size={15} className="shrink-0" />
                  <span className="truncate">
                    {saving
                      ? t("export.saving")
                      : t("export.saveFile", { name: mediaFileName })}
                  </span>
                </button>
              )}
              <button
                onClick={startMediaExport}
                disabled={saving}
                className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                {t("export.reexport")}
              </button>
            </div>
          ) : (
            <button
              onClick={startMediaExport}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 text-sm font-medium text-white transition hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            >
              <Download size={15} />
              {t("export.exportFormat", {
                format:
                  activeTab === "audio"
                    ? audioFormat.toUpperCase()
                    : videoFormat.toUpperCase(),
              })}
            </button>
          ))}

    </ModalDialog>
  );
}

function Stat({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: string;
  accent?: boolean;
}) {
  return (
    <div
      className={`rounded-xl p-3 ${
        accent
          ? "bg-neutral-50 dark:bg-neutral-800/60"
          : "bg-zinc-50 dark:bg-zinc-800/60"
      }`}
    >
      <p
        className={`text-xs ${
          accent
            ? "text-neutral-400 dark:text-neutral-500"
            : "text-zinc-400 dark:text-zinc-500"
        }`}
      >
        {label}
      </p>
      <p
        className={`mt-0.5 text-sm font-semibold tabular-nums ${
          accent
            ? "text-neutral-700 dark:text-neutral-200"
            : "text-zinc-800 dark:text-zinc-100"
        }`}
      >
        {value}
      </p>
    </div>
  );
}
