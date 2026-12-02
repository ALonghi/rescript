"use client";

import { CircleAlert } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { previewIndicator } from "./cleanupModel";

/** Fades in only if a render outlasts this, so a short clip's second-long render doesn't flash. */
const SHOW_AFTER = "delay-300";

/**
 * Whether playback is the clean-up as set, in the corner of the panel's
 * header. While the preview renders it (playback keeps the previous sound
 * meanwhile, never blocked), a ring fills; if the render failed, one quiet
 * line says the preview is off, its tooltip that the export still applies
 * it. Nothing when playback is up to date.
 */
export default function PreviewStatus() {
  const { t } = useI18n();
  const state = useEditorStore((s) => s.cleanupPreview);
  const view = previewIndicator(state);
  return (
    <div role="status" className="ml-auto flex min-w-0 items-center">
      {view?.kind === "rendering" && (
        <span
          title={t("audio.preview.renderingTitle")}
          className={`flex min-w-0 items-center gap-1.5 text-[11.5px] text-zinc-500 transition-opacity duration-200 ease-out starting:opacity-0 dark:text-zinc-400 ${SHOW_AFTER}`}
        >
          <ProgressRing progress={view.progress} />
          <span className="truncate">{t("audio.preview.rendering")}</span>
        </span>
      )}
      {view?.kind === "error" && (
        <span
          title={t("audio.preview.errorTitle")}
          className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-zinc-500 dark:text-zinc-400"
        >
          <CircleAlert size={13} aria-hidden className="shrink-0 text-amber-500 dark:text-amber-400" />
          <span className="truncate">{t("audio.preview.error")}</span>
        </span>
      )}
    </div>
  );
}

const R = 5.25;
const CIRCUMFERENCE = 2 * Math.PI * R;

/** Fills clockwise from the top with `progress` (0–1); spins a short arc while it's unknown. */
function ProgressRing({ progress }: { progress: number | null }) {
  const offset = progress === null ? CIRCUMFERENCE * 0.72 : CIRCUMFERENCE * (1 - progress);
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden
      className={`shrink-0 -rotate-90 ${progress === null ? "motion-safe:animate-spin" : ""}`}
    >
      <circle cx="7" cy="7" r={R} fill="none" strokeWidth="1.75" className="stroke-zinc-200 dark:stroke-zinc-700" />
      <circle
        cx="7"
        cy="7"
        r={R}
        fill="none"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeDasharray={CIRCUMFERENCE}
        strokeDashoffset={offset}
        className="stroke-indigo-500 transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none dark:stroke-indigo-400"
      />
    </svg>
  );
}
