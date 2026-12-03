"use client";

import { useEffect, useRef, useState } from "react";
import { CircleCheck, Info, Link2, PackageCheck, TriangleAlert } from "lucide-react";
import { useI18n } from "../I18nProvider";
import ModalDialog from "../ModalDialog";
import {
  BundleNote,
  BundleOutcome,
  BundleProgress,
  PRIMARY_BUTTON,
  SECONDARY_BUTTON,
} from "./ProjectBundleParts";
import { bundleErrorMessage, bundlePhaseLabel, logBundleError } from "@/lib/bundle/messages";
import { useMediaEngineSupport } from "@/hooks/useMediaEngineSupport";
import type { Translate } from "@/lib/i18n";
import { detectMediaKind, MEDIA_ACCEPT } from "@/lib/media";
import {
  checkRelinkMedia,
  importProjectBundle,
  isBundleError,
  isProjectBundleFile,
  openProjectBundle,
  pickProjectBundle,
  type BundlePhase,
  type OpenedBundle,
} from "@/lib/projectBundle";
import { formatBytes } from "@/lib/projectLibrary";
import { openProjectHere } from "@/lib/projectNavigation";
import ProjectSummary from "./ProjectSummary";
import RelinkPanel, { VERDICT_TITLE, type Relink } from "./RelinkPanel";

type Step =
  | { kind: "reading" }
  /** Not a bundle, damaged, from a newer Rescript, … */
  | { kind: "unreadable"; error: unknown }
  | { kind: "preview"; error: unknown }
  | { kind: "running"; phase: BundlePhase; ratio: number | null }
  | { kind: "opening" }
  /** Saved, but not opened here (the user stayed on the current project). */
  | { kind: "imported"; projectId: string; name: string; error: unknown };

/**
 * Import a .rescript bundle as a new project: read and validate it (just its
 * directory and manifest, so this is quick however big the media), show what
 * it holds, relink the media if it was exported without it, then verify and
 * save it — cancellable while the media is checked — and open it.
 *
 * Every import is a new project; nothing in the library is replaced.
 */
export default function ProjectBundleImport({
  file: requestedFile,
  onBusyChange,
  onClose,
}: {
  file: File;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const engine = useMediaEngineSupport();
  const [file, setFile] = useState(requestedFile);
  const [bundle, setBundle] = useState<OpenedBundle | null>(null);
  const [step, setStep] = useState<Step>({ kind: "reading" });
  const [relink, setRelink] = useState<Relink>({ status: "none" });
  const abortRef = useRef<AbortController | null>(null);
  const mediaInputRef = useRef<HTMLInputElement>(null);
  /** The latest relink pick: an older check finishing late is ignored. */
  const relinkPick = useRef(0);

  useEffect(() => {
    let live = true;
    openProjectBundle(file).then(
      (opened) => {
        if (!live) return;
        setBundle(opened);
        setStep({ kind: "preview", error: null });
      },
      (err: unknown) => {
        if (!live) return;
        logBundleError("Couldn't open the project file.", err);
        setStep({ kind: "unreadable", error: err });
      }
    );
    return () => {
      live = false;
    };
  }, [file]);

  /** Start over with another bundle (picked, or dropped on the dialog). */
  const startOver = (next: File) => {
    relinkPick.current += 1;
    setFile(next);
    setBundle(null);
    setRelink({ status: "none" });
    setStep({ kind: "reading" });
  };

  const chooseAnotherBundle = () => pickProjectBundle(startOver);

  const relinkWith = (media: File) => {
    if (!bundle) return;
    const pick = ++relinkPick.current;
    if (!detectMediaKind(media)) {
      setRelink({ status: "invalid", file: media });
      return;
    }
    setRelink({ status: "checking", file: media });
    checkRelinkMedia(bundle, media).then(
      (check) => {
        if (relinkPick.current === pick) setRelink({ status: "checked", file: media, check });
      },
      (err: unknown) => {
        console.warn("Couldn't check the picked media.", err);
        if (relinkPick.current === pick) setRelink({ status: "unverified", file: media });
      }
    );
  };

  const chooseMedia = () => mediaInputRef.current?.click();

  /** Open the new project here, leaving the current one safely (it may ask). */
  const openImported = async (projectId: string, name: string) => {
    if (engine !== "ready") {
      setStep({ kind: "imported", projectId, name, error: null });
      return;
    }
    setStep({ kind: "opening" });
    try {
      const outcome = await openProjectHere(projectId, { name, t });
      if (outcome === "cancelled") setStep({ kind: "imported", projectId, name, error: null });
      else onClose();
    } catch (err) {
      console.error("Couldn't open the imported project.", err);
      setStep({ kind: "imported", projectId, name, error: err });
    }
  };

  const relinkFile =
    relink.status === "checked" || relink.status === "unverified" ? relink.file : null;

  const runImport = async () => {
    if (!bundle || step.kind === "running") return;
    const media = bundle.media ? undefined : (relinkFile ?? undefined);
    if (!bundle.media && !media) return;
    const controller = new AbortController();
    abortRef.current = controller;
    onBusyChange(true);
    setStep({
      kind: "running",
      phase: bundle.media ? "verifying" : "saving",
      ratio: bundle.media ? 0 : null,
    });
    let imported: { projectId: string; name: string };
    try {
      imported = await importProjectBundle(bundle, {
        media,
        signal: controller.signal,
        onProgress: ({ phase, ratio }) => {
          if (!controller.signal.aborted) setStep({ kind: "running", phase, ratio });
        },
      });
    } catch (err) {
      const cancelled = isBundleError(err) && err.code === "cancelled";
      if (!cancelled) logBundleError("Project import failed.", err);
      abortRef.current = null;
      onBusyChange(false);
      setStep({ kind: "preview", error: cancelled ? null : err });
      return;
    }
    abortRef.current = null;
    // Still busy while it opens: a new request mustn't replace this mid-way.
    await openImported(imported.projectId, imported.name);
    onBusyChange(false);
  };

  /** Escape / the close button: mid-import, ask before stopping. */
  const dismiss = () => {
    if (step.kind === "opening") return;
    if (step.kind === "running") {
      if (step.phase === "saving" || !confirm(t("bundle.confirmStopImport"))) return;
      abortRef.current?.abort();
    }
    onClose();
  };

  const running = step.kind === "running";
  const settled = !(running || step.kind === "opening");
  const verdict = relink.status === "checked" ? relink.check.verdict : null;
  const phase = step.kind === "running" ? step.phase : null;
  const phaseLabel = phase ? bundlePhaseLabel(phase, t) : "";
  const announcement =
    step.kind === "reading"
      ? t("bundle.phaseReading")
      : step.kind === "unreadable"
        ? bundleErrorMessage(step.error, t)
        : step.kind === "running"
          ? phaseLabel
          : step.kind === "opening"
            ? t("bundle.opening")
            : step.kind === "imported"
              ? t("bundle.imported")
              : step.error
                ? "" // shown in an alert note, read out as it appears
                : relink.status === "checking"
                  ? t("bundle.checkingMedia")
                  : relink.status === "invalid"
                    ? t("bundle.error.media-unsupported")
                    : verdict
                      ? t(VERDICT_TITLE[verdict])
                      : "";

  return (
    <ModalDialog
      title={t("bundle.importTitle")}
      subtitle={`${file.name} · ${formatBytes(file.size, locale)}`}
      onDismiss={dismiss}
      dismissible={!(step.kind === "opening" || phase === "saving")}
      busy={!settled}
      focusKey={`${step.kind}:${phase ?? ""}:${relink.status}:${verdict ?? ""}`}
      announcement={announcement}
      onDropFile={
        settled
          ? (dropped) => {
              if (isProjectBundleFile(dropped)) startOver(dropped);
              else if (step.kind === "preview" && bundle && !bundle.media) relinkWith(dropped);
            }
          : undefined
      }
    >
      {/* The relink picker: a sibling of the buttons that open it. */}
      <input
        ref={mediaInputRef}
        type="file"
        accept={MEDIA_ACCEPT}
        tabIndex={-1}
        aria-hidden
        className="sr-only"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          // Allow picking the same file again after "Choose another file".
          event.target.value = "";
          if (picked) relinkWith(picked);
        }}
      />

      {step.kind === "reading" ? (
        <BundleProgress label={t("bundle.phaseReading")} ratio={null} />
      ) : step.kind === "unreadable" ? (
        <div className="transition-opacity duration-200 ease-out starting:opacity-0">
          <BundleOutcome icon={TriangleAlert} tone="error" title={t("bundle.importFailed")}>
            {bundleErrorMessage(step.error, t)}
          </BundleOutcome>
          <div className="mt-5 flex flex-col gap-2">
            <button
              type="button"
              data-autofocus
              onClick={chooseAnotherBundle}
              className={PRIMARY_BUTTON}
            >
              {t("bundle.chooseAnotherFile")}
            </button>
            <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
              {t("common.close")}
            </button>
          </div>
        </div>
      ) : step.kind === "imported" ? (
        <div className="transition-opacity duration-200 ease-out starting:opacity-0">
          <BundleOutcome icon={CircleCheck} title={t("bundle.imported")}>
            {t("bundle.importedHelp", { name: step.name })}
          </BundleOutcome>
          {step.error !== null && (
            <div className="mt-4">
              <BundleNote tone="error" icon={TriangleAlert}>
                {t("error.openProject")}
              </BundleNote>
            </div>
          )}
          <div className="mt-5 flex flex-col gap-2">
            <button
              type="button"
              data-autofocus
              onClick={() => void openImported(step.projectId, step.name)}
              className={PRIMARY_BUTTON}
            >
              {t("bundle.openProject")}
            </button>
            <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
              {t("bundle.done")}
            </button>
          </div>
        </div>
      ) : bundle ? (
        <div className="flex flex-col gap-3">
          <ProjectSummary manifest={bundle.manifest} locale={locale} t={t} />

          {bundle.notices.length > 0 && (
            <BundleNote icon={Info}>{t("bundle.settingsReset")}</BundleNote>
          )}

          {bundle.media ? (
            <div className="flex items-center gap-2.5 rounded-lg bg-zinc-50 px-3 py-2.5 text-[13px] text-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-200">
              <PackageCheck size={15} aria-hidden className="shrink-0 text-zinc-400 dark:text-zinc-500" />
              <span className="min-w-0 flex-1 truncate">{t("bundle.mediaIncluded")}</span>
              <span className="shrink-0 text-[12px] tabular-nums text-zinc-500 dark:text-zinc-400">
                {formatBytes(bundle.manifest.media.size, locale)}
              </span>
            </div>
          ) : (
            <RelinkPanel
              manifest={bundle.manifest}
              relink={relink}
              disabled={!settled}
              locale={locale}
              t={t}
              onChange={chooseMedia}
            />
          )}

          {step.kind === "preview" && step.error !== null && (
            <BundleNote tone="error" icon={TriangleAlert}>
              <span role="alert">{bundleErrorMessage(step.error, t)}</span>
            </BundleNote>
          )}

          <div className="mt-2">
            {step.kind === "running" || step.kind === "opening" ? (
              <div className="flex flex-col gap-3">
                <BundleProgress
                  label={step.kind === "opening" ? t("bundle.opening") : phaseLabel}
                  ratio={step.kind === "running" ? step.ratio : null}
                />
                {step.kind === "running" && step.phase === "verifying" && (
                  <p className="text-xs text-zinc-400 dark:text-zinc-500">
                    {t("bundle.largeFileHelp")}
                  </p>
                )}
                <button
                  type="button"
                  data-autofocus
                  disabled={step.kind === "opening" || step.phase === "saving"}
                  onClick={() => abortRef.current?.abort()}
                  className={SECONDARY_BUTTON}
                >
                  {t("common.cancel")}
                </button>
              </div>
            ) : (
              <PreviewActions
                needsMedia={!bundle.media}
                relink={relink}
                t={t}
                onImport={() => void runImport()}
                onChooseMedia={chooseMedia}
              />
            )}
            {step.kind === "preview" && (
              <p className="mt-3 text-center text-xs text-zinc-400 dark:text-zinc-500">
                {t("bundle.addsNew")}
              </p>
            )}
          </div>
        </div>
      ) : null}
    </ModalDialog>
  );
}

/** The bottom buttons while previewing: import, or first get the media it needs. */
function PreviewActions({
  needsMedia,
  relink,
  t,
  onImport,
  onChooseMedia,
}: {
  needsMedia: boolean;
  relink: Relink;
  t: Translate;
  onImport: () => void;
  onChooseMedia: () => void;
}) {
  if (needsMedia && (relink.status === "none" || relink.status === "invalid")) {
    return (
      <button type="button" data-autofocus onClick={onChooseMedia} className={PRIMARY_BUTTON}>
        <Link2 size={15} aria-hidden className="shrink-0" />
        {t(relink.status === "none" ? "bundle.chooseMedia" : "bundle.chooseAnotherFile")}
      </button>
    );
  }
  if (needsMedia && relink.status === "checked" && relink.check.verdict === "mismatch") {
    // Probably the wrong file: picking another is the safe default.
    return (
      <div className="flex flex-col gap-2">
        <button type="button" data-autofocus onClick={onChooseMedia} className={PRIMARY_BUTTON}>
          <Link2 size={15} aria-hidden className="shrink-0" />
          {t("bundle.chooseAnotherFile")}
        </button>
        <button type="button" onClick={onImport} className={SECONDARY_BUTTON}>
          {t("bundle.importAnyway")}
        </button>
      </div>
    );
  }
  const checking = needsMedia && relink.status === "checking";
  return (
    <button
      type="button"
      data-autofocus
      disabled={checking}
      onClick={onImport}
      className={PRIMARY_BUTTON}
    >
      {t("bundle.importAndOpen")}
    </button>
  );
}
