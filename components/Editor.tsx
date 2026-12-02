"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Group, Panel, Separator, useDefaultLayout } from "react-resizable-panels";
import { useEditorStore } from "@/lib/store";
import { hydratePlaybackRatePreference } from "@/lib/store/preferences";
import { getCutRanges, isWordCutOut } from "@/lib/edits";
import { getFFmpeg, releaseFFmpeg } from "@/lib/ffmpeg";
import { activeMediaEngine, extractAudio } from "@/lib/mediaEngine";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { isNetworkError } from "@/lib/network";
import { isElectron } from "@/lib/platform";
import { reportError } from "@/lib/sentry";
import { syncTelemetryPref } from "@/lib/telemetry";
import { useMediaEngineSupport } from "@/hooks/useMediaEngineSupport";
import { useDesktopMenu } from "@/hooks/useDesktopMenu";
import { useProjectSession } from "@/hooks/useProjectSession";
import { useIsDesktopLayout } from "@/hooks/useIsDesktopLayout";
import { cancelTranscription, useTranscriber } from "@/hooks/useTranscriber";
import { channelStatsFor, detectMediaKind, MEDIA_ACCEPT } from "@/lib/media";
import TopBar from "./TopBar";
import DesktopAppBanner from "./DesktopAppBanner";
import UploadScreen from "./UploadScreen";
import TranscriptPanel from "./TranscriptPanel";
import MediaPreview from "./MediaPreview";
import Timeline from "./Timeline";
import ExportDialog from "./ExportDialog";
import ProjectBundleDialog from "./bundle/ProjectBundleDialog";
import { Download, Redo2, Undo2 } from "lucide-react";
import LogoLoader from "./LogoLoader";
import SettingsMenu from "./SettingsMenu";
import ModelSelector, {
  LanguageSection,
  ModelOption,
  ModelOptionSeparator,
} from "./ModelSelector";
import ImportTranscriptOption from "./ImportTranscriptOption";
import { isModelId, loadModelPreference, MODEL_ORDER } from "@/lib/models";
import { BUNDLE_ACCEPT, isProjectBundleFile } from "@/lib/projectBundle";
import { useBundleRequests } from "@/lib/bundleRequests";
import { prepareToLeaveProject } from "@/lib/projectNavigation";
import { isInModalDialog, isTypingTarget } from "@/lib/keyboard";
import { en } from "@/lib/i18n/messages/en";
import { useI18n } from "./I18nProvider";

/** How long the desktop mode-change overlay stays up. Matches the macOS
 *  `setBounds(..., animate)` duration plus a small buffer so the layout
 *  underneath isn't revealed mid-resize. */
const WINDOW_MODE_OVERLAY_MS = 380;

/** Transcript and preview split, resizable in both orientations. Wide screens
 *  put the transcript first (left of the preview); stacked screens lead with
 *  the preview on top. Each orientation remembers its own sizes. */
function SplitWorkspace({ orientation }: { orientation: "horizontal" | "vertical" }) {
  const horizontal = orientation === "horizontal";
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: `editor-workspace-${orientation}`,
    storage: typeof window !== "undefined" ? localStorage : undefined,
  });

  const preview = (
    <Panel
      id="media"
      defaultSize={horizontal ? "44%" : "34vh"}
      minSize={horizontal ? 320 : 140}
      className="flex min-h-0 min-w-0 flex-col"
    >
      <MediaPreview />
    </Panel>
  );
  const transcript = (
    <Panel
      id="transcript"
      defaultSize={horizontal ? "56%" : "66%"}
      minSize={horizontal ? "20%" : 160}
      className="flex min-h-0 min-w-0 flex-col"
    >
      <TranscriptPanel />
    </Panel>
  );
  const separator = (
    <Separator
      className={`${horizontal ? "w-px" : "h-px"} bg-zinc-200 outline-none transition-colors hover:bg-zinc-300 data-[separator=active]:bg-zinc-300 data-[separator=focus]:bg-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:data-[separator=active]:bg-zinc-700 dark:data-[separator=focus]:bg-zinc-700`}
    />
  );

  return (
    <Group
      orientation={orientation}
      className="min-h-0 flex-1"
      defaultLayout={defaultLayout}
      onLayoutChanged={onLayoutChanged}
      // The hairline divider is too small to hit with a finger; widen the
      // touch target well past its visual size.
      resizeTargetMinimumSize={{ coarse: 32, fine: 10 }}
    >
      {horizontal ? (
        <>
          {transcript}
          {separator}
          {preview}
        </>
      ) : (
        <>
          {preview}
          {separator}
          {transcript}
        </>
      )}
    </Group>
  );
}

function EditorWorkspace() {
  const isDesktop = useIsDesktopLayout();
  const mediaKind = useEditorStore((s) => s.mediaKind);
  // Audio has no visual preview — give the transcript the full workspace and
  // mount MediaPreview off-layout so the hidden <audio> element still drives
  // playback / spacebar / timeline controls.
  if (mediaKind === "audio") {
    return (
      <>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <TranscriptPanel />
        </div>
        <MediaPreview />
      </>
    );
  }
  // Keyed so crossing the breakpoint remounts the group and restores that
  // orientation's saved layout instead of carrying sizes across.
  return isDesktop ? (
    <SplitWorkspace key="horizontal" orientation="horizontal" />
  ) : (
    <SplitWorkspace key="vertical" orientation="vertical" />
  );
}

export default function Editor() {
  const { t } = useI18n();
  const status = useEditorStore((s) => s.status);
  const videoFile = useEditorStore((s) => s.videoFile);
  // Identifies the loaded media: a new one each time a file or project is
  // opened, including a direct switch from one project to another.
  const mediaUrl = useEditorStore((s) => s.mediaUrl);
  const skipTranscription = useEditorStore((s) => s.skipTranscription);
  const loadVideo = useEditorStore((s) => s.loadVideo);
  const { transcribe } = useTranscriber();

  const canUndo = useEditorStore((s) => s.past.length > 0);
  const canRedo = useEditorStore((s) => s.future.length > 0);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const setExportOpen = useEditorStore((s) => s.setExportOpen);

  const [modeTransitioning, setModeTransitioning] = useState(false);
  const wasIdle = useRef(status === "idle");

  // File › Open Project… reaches the same picker the upload screen uses, from
  // anywhere in the app.
  const menuInputRef = useRef<HTMLInputElement>(null);
  const engineReady = useMediaEngineSupport() === "ready";
  const openFilePicker = useCallback(() => menuInputRef.current?.click(), []);
  useDesktopMenu(openFilePicker, engineReady);
  useProjectSession(engineReady);

  const startMenuFile = useCallback(
    async (file: File) => {
      const s = useEditorStore.getState();
      if (s.status === "idle") {
        // The upload screen's source menu may be waiting on a transcript file.
        if (s.source === "import") {
          if (!s.pendingTranscript) {
            alert(t("editor.chooseTranscript"));
            return;
          }
          loadVideo(file, {
            words: s.pendingTranscript.words,
            speakers: s.pendingTranscript.speakers,
          });
          return;
        }
        loadVideo(file);
        return;
      }
      // Opened over a project: a switch like picking another project. Leave
      // it the same way — asking first if that cancels work in progress, and
      // saving its last edits — then leave nothing of it behind that
      // loadVideo keeps: playback, the export dialog, an imported transcript
      // as source.
      if (!(await prepareToLeaveProject(t))) return;
      const current = useEditorStore.getState();
      current.videoEl?.pause();
      current.setPlaying(false);
      current.setExportOpen(false);
      if (!isModelId(current.source)) current.setSource(loadModelPreference());
      loadVideo(file);
    },
    [loadVideo, t]
  );

  // A file picked before the media engine is known to be usable waits here
  // instead of failing on load.
  const deferredFile = useRef<File | null>(null);
  const startMenuFileRef = useRef(startMenuFile);
  useEffect(() => {
    startMenuFileRef.current = startMenuFile;
  }, [startMenuFile]);

  useEffect(() => {
    hydratePlaybackRatePreference();
  }, []);
  useEffect(() => {
    if (!engineReady || !deferredFile.current) return;
    const file = deferredFile.current;
    deferredFile.current = null;
    void startMenuFileRef.current(file);
  }, [engineReady]);

  const handleMenuFile = useCallback(
    (file: File | undefined) => {
      if (!file) return;
      // A .rescript project file opens as a new project, through the bundle
      // dialog, without leaving the current one until it's ready.
      if (isProjectBundleFile(file)) {
        useBundleRequests.getState().requestImport(file);
        return;
      }
      if (!detectMediaKind(file)) {
        alert(t("editor.chooseMedia"));
        return;
      }
      if (!engineReady) {
        deferredFile.current = file;
        return;
      }
      void startMenuFile(file);
    },
    [engineReady, startMenuFile, t]
  );

  // Keeps the desktop shell's copy of the crash-report preference in sync.
  useEffect(() => syncTelemetryPref(), []);

  // Processing pipeline: load ffmpeg -> extract audio -> (maybe) transcribe.
  // Restored projects already have words; they only need PCM for the waveform.
  //
  // Runs again for every new file, whether the editor came back through the
  // home screen or switched straight from one project to another. A run whose
  // file has since been replaced stops writing to the store, so it can't land
  // the old project's waveform or status on the new one.
  const startedFor = useRef<File | null>(null);
  useEffect(() => {
    if (startedFor.current === videoFile) return;
    if (startedFor.current) {
      // Whatever still runs belongs to the file we're leaving: its speech
      // model, and the wasm engine, whose single instance an extraction (or
      // export) still in flight would otherwise share with the next file's.
      // Native jobs are cancelled by the store as it swaps the file.
      cancelTranscription();
      void releaseFFmpeg();
    }
    startedFor.current = videoFile;
    if (!videoFile) return;
    const restoreOnly = useEditorStore.getState().skipTranscription;
    const stale = () => useEditorStore.getState().videoFile !== videoFile;
    (async () => {
      const s = useEditorStore.getState();
      try {
        // The desktop app extracts with native ffmpeg in the main process, so
        // there is no wasm core to load (or to release afterwards).
        if ((await activeMediaEngine()) === "wasm") {
          s.setProgress({ message: en["progress.loadingMediaEngine"], value: null });
          await getFFmpeg();
          if (stale()) return;
        }
        s.setProgress({ message: en["progress.extractingAudio"], value: null });
        const audio = await extractAudio(videoFile, (staging) => {
          // A restored project whose original moved: its saved bytes are
          // copied out for ffmpeg first, which takes a moment on big files.
          if (stale()) return;
          s.setProgress({
            message: en[staging ? "progress.preparingMedia" : "progress.extractingAudio"],
            value: null,
          });
        });
        if (stale()) return;
        s.setAudio(audio);
        s.setChannelStats(channelStatsFor(videoFile));
        // ffmpeg's gigabyte is pure overhead from here until the user exports,
        // and holding it through model instantiation is what makes WebKit kill
        // the tab. Export re-initialises it lazily from the HTTP cache. A no-op
        // when nothing was loaded.
        await releaseFFmpeg();
        if (stale()) return;
        if (restoreOnly || !audio) {
          s.setStatus("ready");
          s.setProgress({ message: "", value: null });
        } else {
          transcribe(audio, audio.length / VAD_SAMPLE_RATE);
        }
      } catch (err) {
        if (stale()) return;
        console.error("Processing pipeline failed:", err);
        // Same reasoning as the worker's error path: a dropped connection while
        // pulling the media engine is the user's network, not a bug, and
        // "Failed to fetch" tells them nothing about what to do next.
        if (isNetworkError(err)) {
          s.setError(en["error.mediaEngineNetwork"]);
          return;
        }
        reportError(err, "media-pipeline");
        s.setError(
          err instanceof Error ? err.message : en["error.processFile"]
        );
      }
    })();
  }, [videoFile, skipTranscription, transcribe]);

  // The desktop shell opens as a small upload window and grows once the
  // three-pane editor takes over (and shrinks back on "start over").
  // Cover the swap with a brief overlay so the layout reflow isn't visible
  // while the window animates between sizes. The overlay's own effect hides
  // it, so nothing else re-running (a status change mid-swap — preparing →
  // transcribing → error can all land within those few hundred ms — or a
  // StrictMode remount) can cancel that timer and leave it up for good.
  const idle = status === "idle";
  useEffect(() => {
    window.rescriptDesktop?.setWindowMode(idle ? "compact" : "expanded");
    if (!isElectron || wasIdle.current === idle) return;
    wasIdle.current = idle;
    setModeTransitioning(true);
  }, [idle]);
  useEffect(() => {
    if (!modeTransitioning) return;
    const timer = window.setTimeout(() => setModeTransitioning(false), WINDOW_MODE_OVERLAY_MS);
    return () => window.clearTimeout(timer);
  }, [modeTransitioning]);

  // Global shortcuts: space = play/pause, < / > = slower / faster,
  // ⌘Z / ⇧⌘Z = undo / redo, S = split,
  // Delete/Backspace = delete selected clip or restore selected cut / cut words.
  // Capture phase so Space is ours before a focused <button> synthesizes a click
  // (which would double-toggle playback and look like the hotkey "didn't work").
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      // Keys pressed in an open menu belong to it: Space picks the focused
      // item, and S / Delete mustn't edit the transcript behind it.
      const popup =
        e.target instanceof Element
          ? e.target.closest('[role="menu"], [role="dialog"]')
          : null;
      if (popup?.getAttribute("role") === "menu") return;
      // A modal dialog owns the keyboard: Space presses its buttons, and the
      // project behind it can't be edited (or undone) from there.
      if (isInModalDialog(e.target)) return;
      // A panel of controls (the caption panel) keeps Space for the focused
      // button / radio / switch, as a keyboard user expects.
      if (e.code === "Space" && popup?.hasAttribute("data-own-space")) return;
      // A popup panel (e.g. the speed control) keeps transport keys — Space,
      // < / > — but must not edit the transcript behind it either.
      const inPopup = popup != null;
      const s = useEditorStore.getState();
      if (e.code === "Space" && s.videoEl && !s.exportOpen) {
        e.preventDefault();
        e.stopPropagation();
        s.togglePlayback();
      } else if (
        (e.key === "<" || e.key === ">") &&
        // Some layouts (e.g. Windows AltGr = Ctrl+Alt) need modifiers to type
        // < or >; only a bare Ctrl / ⌘ chord belongs to something else.
        !e.metaKey &&
        !(e.ctrlKey && !e.altKey) &&
        s.videoEl &&
        !s.exportOpen
      ) {
        e.preventDefault();
        s.stepPlaybackRate(e.key === ">" ? 1 : -1);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) s.redo();
        else s.undo();
      } else if (
        e.key.toLowerCase() === "s" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !inPopup &&
        s.status === "ready" &&
        !s.exportOpen
      ) {
        e.preventDefault();
        s.splitAtPlayhead();
      } else if (
        (e.key === "Delete" || e.key === "Backspace") &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !inPopup &&
        s.status === "ready" &&
        !s.exportOpen
      ) {
        // Cut region selected → restore it (also covers cut words clicked on
        // the timeline, which select their cut). Kept words → cut them. Clip
        // selected with no words → delete the clip.
        if (s.selectedCutIndex != null) {
          e.preventDefault();
          e.stopPropagation();
          s.restoreSelectedCut();
          return;
        }
        if (s.selectedWordIds.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
          const selected = s.words.filter((w) => s.selectedWordIds.includes(w.id));
          const allCutOut =
            selected.length > 0 && selected.every((w) => isWordCutOut(w, cuts));
          if (allCutOut) s.restoreWords(s.selectedWordIds);
          else s.deleteWords(s.selectedWordIds);
          s.setSelectedWords([]);
          return;
        }
        if (s.selectedClipIndex != null) {
          e.preventDefault();
          e.stopPropagation();
          s.deleteSelectedClip();
        }
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, []);

  // Flush pending autosave when the tab hides or unloads.
  useEffect(() => {
    const flush = () => {
      void import("@/lib/autosave").then((m) => m.flushProjectAutosave());
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <DesktopAppBanner />
      {status === "idle" ? (
        <>
          {isElectron && <TopBar>
            <ModelSelector groupLabel={t("model.transcriptSource")}>
              {MODEL_ORDER.map((id) => (
                <ModelOption key={id} id={id} />
              ))}
              <ModelOptionSeparator />
              <LanguageSection />
              <ModelOptionSeparator />
              <ImportTranscriptOption />
            </ModelSelector>
            <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
            <SettingsMenu />
          </TopBar>}
          <UploadScreen onFile={loadVideo} />
        </>
      ) : (
        <>
          <TopBar>
            <button
              onClick={undo}
              disabled={!canUndo}
              title={t("editor.undo")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              <Undo2 size={16} />
            </button>
            <button
              onClick={redo}
              disabled={!canRedo}
              title={t("editor.redo")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              <Redo2 size={16} />
            </button>
            <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
            <button
              // Focused first (Safari doesn't focus a pressed button), so the dialog hands focus back here.
              onClick={(e) => {
                e.currentTarget.focus();
                setExportOpen(true);
              }}
              disabled={status !== "ready" && status !== "exporting"}
              aria-label={t("editor.export")}
              className="flex ml-1 h-8 items-center gap-1.5 rounded-full bg-zinc-900 px-2.5 text-[13px] font-medium text-white transition hover:bg-zinc-700 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 sm:px-4 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            >
              <Download size={14} />
              {/* Phones need the room for the project name. */}
              <span className="hidden sm:inline">{t("editor.export")}</span>
            </button>
            <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
            <SettingsMenu />
          </TopBar>
          {/* Keyed by the media so a direct project switch starts them fresh
              (zoom, scroll, open word popovers), as coming from home does. */}
          <EditorWorkspace key={`workspace:${mediaUrl}`} />
          <Timeline key={`timeline:${mediaUrl}`} />
        </>
      )}
      {modeTransitioning && (
        <div
          className="absolute inset-0 z-50 flex items-center justify-center bg-zinc-50 dark:bg-zinc-950"
          aria-busy="true"
          aria-live="polite"
        >
          <LogoLoader size={44} />
        </div>
      )}
      {isElectron && (
        // Present in the layout tree (not display:none) so the native menu's
        // click() reliably opens the picker.
        <input
          ref={menuInputRef}
          type="file"
          accept={`${MEDIA_ACCEPT},${BUNDLE_ACCEPT}`}
          className="sr-only"
          onChange={(e) => {
            handleMenuFile(e.target.files?.[0]);
            // Allow re-picking the same file after a "start over".
            e.target.value = "";
          }}
        />
      )}
      {/* Per project too: a render, error or resolution picked for the last
          file means nothing for the next one. */}
      <ExportDialog key={`export:${mediaUrl}`} />
      {/* Not per project: an import outlives the screen it started on. */}
      <ProjectBundleDialog />
    </div>
  );
}
