"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CircleCheck, Download, FileBox, FolderOpen, Info, Loader2, TriangleAlert } from "lucide-react";
import { useI18n } from "../I18nProvider";
import ModalDialog from "../ModalDialog";
import { revealLabelKey } from "../ExportDialog";
import {
  BundleNote,
  BundleOutcome,
  BundleProgress,
  PRIMARY_BUTTON,
  SECONDARY_BUTTON,
} from "./ProjectBundleParts";
import { bundleErrorMessage, bundlePhaseLabel, logBundleError } from "@/lib/bundle/messages";
import { localizeRuntimeMessage } from "@/lib/i18n";
import {
  bundleExportAsksWhere,
  bundleFileName,
  chooseBundleDestination,
  exportOpenProjectBundle,
  exportProjectBundle,
  getProjectBundleSizes,
  revealProjectBundle,
  type BundlePhase,
  type BundleTarget,
  type BundleSizes,
  type ExportBundleOptions,
  type ExportBundleResult,
} from "@/lib/projectBundle";
import { getProjectMeta } from "@/lib/projects";
import { formatBytes } from "@/lib/projectLibrary";
import { projectBusyTask, saveCurrentProject } from "@/lib/projectNavigation";
import { useEditorStore } from "@/lib/store";

/** Remembers the last choice: people who share project-only files tend to keep doing so. */
const INCLUDE_MEDIA_KEY = "rescript.bundle-include-media";

function loadIncludeMedia(): boolean {
  try {
    return window.localStorage.getItem(INCLUDE_MEDIA_KEY) !== "false";
  } catch {
    // Private mode / disabled storage.
    return true;
  }
}

function saveIncludeMedia(value: boolean): void {
  try {
    window.localStorage.setItem(INCLUDE_MEDIA_KEY, String(value));
  } catch {
    // Private mode / disabled storage: the choice just isn't remembered.
  }
}

type Step =
  | { kind: "choose"; error: unknown }
  | { kind: "running"; phase: BundlePhase; ratio: number | null }
  | {
      kind: "done";
      fileName: string;
      size: number;
      savedId?: string;
      includeMedia: boolean;
    };

/**
 * Export a project as a .rescript bundle: with its media (one self-contained
 * file) or project only (small; whoever opens it relinks their own copy of the
 * media). Then progress, cancellable while the media is copied, and the result.
 *
 * @param projectId A saved project from the library, or null for the one open
 *   in the editor — exported as it is on screen, after saving it so the
 *   library matches. That one can't be exported while it's still loading,
 *   transcribing or rendering, or before it has been saved at all.
 */
export default function ProjectBundleExport({
  projectId,
  onBusyChange,
  onClose,
}: {
  projectId: string | null;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const groupName = useId();
  const isOpenProject = projectId === null;

  // The open project this dialog is about, as it was when the dialog opened.
  const [openFile] = useState(() => (isOpenProject ? useEditorStore.getState().videoFile : null));
  const currentFile = useEditorStore((s) => s.videoFile);
  const status = useEditorStore((s) => s.status);
  const openProjectId = useEditorStore((s) => s.projectId);
  const progressMessage = useEditorStore((s) => s.progress.message);

  const [savedName, setSavedName] = useState<string | null>(null);
  const [sizes, setSizes] = useState<BundleSizes | null>(null);
  /** The saved project to export no longer exists. */
  const [missing, setMissing] = useState(false);
  const [includeMedia, setIncludeMedia] = useState(loadIncludeMedia);
  const [step, setStep] = useState<Step>({ kind: "choose", error: null });
  const abortRef = useRef<AbortController | null>(null);

  // What the two choices weigh. The open project is saved first, so the
  // library copy the sizes come from matches what's on screen.
  useEffect(() => {
    let live = true;
    void (async () => {
      if (projectId !== null) {
        const [meta, next] = await Promise.all([
          getProjectMeta(projectId).catch(() => null),
          getProjectBundleSizes(projectId).catch(() => null),
        ]);
        if (!live) return;
        if (!meta) {
          setMissing(true);
          return;
        }
        setSavedName(meta.name);
        setSizes(next);
        return;
      }
      await saveCurrentProject();
      const id = useEditorStore.getState().projectId;
      const next = id ? await getProjectBundleSizes(id).catch(() => null) : null;
      if (live) setSizes(next);
    })();
    return () => {
      live = false;
    };
  }, [projectId]);

  // The open project went away behind the dialog (a desktop menu command, or
  // deleted in another window), or there never was one: nothing to export here.
  const projectGone = isOpenProject && (openFile === null || currentFile !== openFile);
  useEffect(() => {
    if (projectGone && step.kind === "choose") onClose();
  }, [projectGone, step.kind, onClose]);

  const name = isOpenProject ? (openFile?.name ?? "") : (savedName ?? "");
  const busyTask = isOpenProject ? projectBusyTask(status) : null;
  const blockedReason = !isOpenProject
    ? null
    : busyTask
      ? `${
          busyTask === "exporting"
            ? t("export.renderingNative")
            : localizeRuntimeMessage(progressMessage, t) || t("common.loading")
        } · ${t("bundle.exportBusy")}`
      : openProjectId === null
        ? t("bundle.exportUnsaved")
        : null;
  // The desktop app and Chromium ask where to save (a Save dialog) before
  // writing; other browsers download.
  const [saveDialog] = useState(bundleExportAsksWhere);
  const running = step.kind === "running";

  const run = async () => {
    if (running || missing || blockedReason) return;
    const controller = new AbortController();
    abortRef.current = controller;
    onBusyChange(true);
    saveIncludeMedia(includeMedia);
    setStep({ kind: "running", phase: "preparing", ratio: null });
    let target: BundleTarget | null = null;
    try {
      // Where to save comes first, while this click still counts as a user
      // gesture: the browser's Save dialog won't open without one.
      target = await chooseBundleDestination(bundleFileName(name), {
        title: t("bundle.exportTitle"),
        fileType: t("bundle.fileType"),
      });
      if (!target) {
        setStep({ kind: "choose", error: null });
        return;
      }
      const options: ExportBundleOptions = {
        includeMedia,
        signal: controller.signal,
        target,
        onProgress: ({ phase, ratio }) => {
          if (!controller.signal.aborted) setStep({ kind: "running", phase, ratio });
        },
      };
      let result: ExportBundleResult;
      if (projectId !== null) {
        result = await exportProjectBundle(projectId, options);
      } else {
        // Save first so the library matches what's exported.
        await saveCurrentProject();
        const state = useEditorStore.getState();
        result =
          state.videoFile === openFile
            ? await exportOpenProjectBundle(state, options)
            : { status: "cancelled" };
      }
      setStep(
        result.status === "saved"
          ? {
              kind: "done",
              fileName: result.fileName,
              size: result.size,
              savedId: result.savedId,
              includeMedia,
            }
          : // Stopped, or the Save dialog was dismissed: back to the choice.
            { kind: "choose", error: null }
      );
    } catch (err) {
      logBundleError("Project export failed.", err);
      setStep({ kind: "choose", error: err });
    } finally {
      // Drops the chosen file if nothing was saved to it (a no-op after a save).
      await target?.abort();
      abortRef.current = null;
      onBusyChange(false);
    }
  };

  /** Escape / the close button: mid-export, ask before throwing the file away. */
  const dismiss = () => {
    if (step.kind !== "running") {
      onClose();
      return;
    }
    if (step.phase === "finishing" || !confirm(t("bundle.confirmStopExport"))) return;
    abortRef.current?.abort();
    onClose();
  };

  const phase = step.kind === "running" ? step.phase : null;
  const phaseLabel = phase ? bundlePhaseLabel(phase, t, { saveDialog }) : "";
  // Errors aren't repeated here: their note is an alert, read out as it appears.
  const announcement =
    step.kind === "running" ? phaseLabel : step.kind === "done" ? t("bundle.exported") : "";

  return (
    <ModalDialog
      title={t("bundle.exportTitle")}
      subtitle={name || "\u00a0"}
      onDismiss={dismiss}
      dismissible={phase !== "finishing"}
      busy={running}
      focusKey={missing ? "missing" : step.kind}
      announcement={announcement}
    >
      {step.kind === "done" ? (
        <div className="transition-opacity duration-200 ease-out starting:opacity-0">
          <BundleOutcome icon={CircleCheck} title={t("bundle.exported")}>
            <span className="flex min-w-0 items-center gap-1.5">
              <FileBox size={13} aria-hidden className="shrink-0 text-zinc-400 dark:text-zinc-500" />
              <span className="min-w-0 truncate">{step.fileName}</span>
              <span className="shrink-0 tabular-nums">· {formatBytes(step.size, locale)}</span>
            </span>
          </BundleOutcome>
          {!step.includeMedia && (
            <div className="mt-4">
              <BundleNote icon={Info}>{t("bundle.needsMedia", { name })}</BundleNote>
            </div>
          )}
          <div className="mt-5 flex flex-col gap-2">
            {step.savedId ? (
              <>
                <button
                  type="button"
                  data-autofocus
                  onClick={() => {
                    if (step.savedId) void revealProjectBundle(step.savedId);
                  }}
                  className={PRIMARY_BUTTON}
                >
                  <FolderOpen size={15} aria-hidden className="shrink-0" />
                  <span className="truncate">{t(revealLabelKey())}</span>
                </button>
                <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
                  {t("bundle.done")}
                </button>
              </>
            ) : (
              <button type="button" data-autofocus onClick={onClose} className={PRIMARY_BUTTON}>
                {t("bundle.done")}
              </button>
            )}
          </div>
        </div>
      ) : missing ? (
        <div className="transition-opacity duration-200 ease-out starting:opacity-0">
          <BundleOutcome icon={TriangleAlert} tone="error" title={t("bundle.exportFailed")}>
            {t("bundle.error.project-missing")}
          </BundleOutcome>
          <div className="mt-5">
            <button type="button" data-autofocus onClick={onClose} className={PRIMARY_BUTTON}>
              {t("common.close")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <fieldset disabled={running} className="min-w-0">
            <legend className="sr-only">{t("bundle.contentsLabel")}</legend>
            <div className="flex flex-col gap-2">
              <ContentChoice
                name={groupName}
                checked={includeMedia}
                onSelect={() => setIncludeMedia(true)}
                title={t("bundle.withMedia")}
                help={t("bundle.withMediaHelp")}
                size={sizes ? formatBytes(sizes.withMedia, locale) : null}
              />
              <ContentChoice
                name={groupName}
                checked={!includeMedia}
                onSelect={() => setIncludeMedia(false)}
                title={t("bundle.projectOnly")}
                help={t("bundle.projectOnlyHelp")}
                size={sizes ? formatBytes(sizes.projectOnly, locale) : null}
              />
            </div>
          </fieldset>

          {(blockedReason || (step.kind === "choose" && step.error !== null)) && (
            <div className="mt-4 flex flex-col gap-2">
              {blockedReason && (
                <BundleNote icon={Loader2} spin>
                  {blockedReason}
                </BundleNote>
              )}
              {step.kind === "choose" && step.error !== null && (
                <BundleNote tone="error" icon={TriangleAlert}>
                  <span role="alert">{bundleErrorMessage(step.error, t)}</span>
                </BundleNote>
              )}
            </div>
          )}

          <div className="mt-5">
            {step.kind === "running" ? (
              <div className="flex flex-col gap-3">
                <BundleProgress label={phaseLabel} ratio={step.ratio} />
                {step.phase === "writing" && (
                  <p className="text-xs text-zinc-400 dark:text-zinc-500">
                    {t("bundle.largeFileHelp")}
                  </p>
                )}
                <button
                  type="button"
                  data-autofocus
                  disabled={step.phase === "finishing"}
                  onClick={() => abortRef.current?.abort()}
                  className={SECONDARY_BUTTON}
                >
                  {t("common.cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void run()}
                disabled={blockedReason !== null}
                className={PRIMARY_BUTTON}
              >
                <Download size={15} aria-hidden className="shrink-0" />
                {t(saveDialog ? "bundle.exportActionDialog" : "bundle.exportAction")}
              </button>
            )}
          </div>
        </>
      )}
    </ModalDialog>
  );
}

/** One of the two export choices: a radio card with its size and trade-off. */
function ContentChoice({
  name,
  checked,
  onSelect,
  title,
  help,
  size,
}: {
  name: string;
  checked: boolean;
  onSelect: () => void;
  title: string;
  help: ReactNode;
  /** Formatted size, or null while it's being worked out. */
  size: string | null;
}) {
  return (
    <label
      className={`relative flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-3 transition-colors has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-zinc-500 dark:has-[:focus-visible]:outline-zinc-400 ${
        checked
          ? "border-zinc-900 bg-zinc-50 dark:border-zinc-300 dark:bg-zinc-800/50"
          : "border-zinc-200 hover:border-zinc-300 hover:bg-zinc-50/60 dark:border-zinc-800 dark:hover:border-zinc-700 dark:hover:bg-zinc-800/30"
      }`}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        onChange={onSelect}
        data-autofocus={checked || undefined}
        className="sr-only"
      />
      <span
        aria-hidden
        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
          checked
            ? "border-zinc-900 bg-zinc-900 dark:border-zinc-100 dark:bg-zinc-100"
            : "border-zinc-300 bg-white dark:border-zinc-600 dark:bg-zinc-900"
        }`}
      >
        <span
          className={`h-1.5 w-1.5 rounded-full bg-white transition-opacity dark:bg-zinc-900 ${
            checked ? "opacity-100" : "opacity-0"
          }`}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-3">
          <span className="text-[13px] font-medium text-zinc-900 dark:text-zinc-50">{title}</span>
          <span className="min-w-12 shrink-0 text-right text-[12px] tabular-nums text-zinc-500 dark:text-zinc-400">
            {size}
          </span>
        </span>
        <span className="mt-0.5 block text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          {help}
        </span>
      </span>
    </label>
  );
}
