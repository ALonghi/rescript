"use client";

import { AudioLines, Film } from "lucide-react";
import { formatTime } from "@/lib/edits";
import { formatRelativeTime, type Translate, type UiLocale } from "@/lib/i18n";
import type { BundleManifest } from "@/lib/projectBundle";

/** What's in the bundle: poster frame, name, kind, length, words, last edit. */
export default function ProjectSummary({
  manifest,
  locale,
  t,
}: {
  manifest: BundleManifest;
  locale: UiLocale;
  t: Translate;
}) {
  const { project } = manifest;
  const audio = project.mediaKind === "audio";
  const KindIcon = audio ? AudioLines : Film;
  const count = project.words.length;
  const words =
    count === 1
      ? t("bundle.wordCountOne")
      : t("bundle.wordCount", { count: new Intl.NumberFormat(locale).format(count) });
  return (
    <div className="flex items-center gap-3 rounded-xl border border-zinc-200 p-2.5 transition-opacity duration-200 ease-out starting:opacity-0 dark:border-zinc-800">
      <span className="relative flex aspect-video w-24 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-zinc-100 dark:bg-zinc-800">
        {project.thumbnail ? (
          // A validated image data URL from the bundle; nothing for next/image to optimise.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={project.thumbnail} alt="" draggable={false} className="h-full w-full object-cover" />
        ) : (
          <KindIcon size={18} aria-hidden className="text-zinc-400 dark:text-zinc-500" />
        )}
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-zinc-900/5 dark:ring-white/10"
        />
      </span>
      <div className="min-w-0 flex-1">
        <p
          className="truncate text-[14px] font-medium leading-snug text-zinc-900 dark:text-zinc-50"
          title={project.name}
        >
          {project.name}
        </p>
        <p className="mt-0.5 truncate text-[12px] text-zinc-500 dark:text-zinc-400">
          {t(audio ? "export.audio" : "export.video")}
          {project.duration > 0 ? ` · ${formatTime(project.duration)}` : ""} · {words}
        </p>
        <p className="truncate text-[12px] text-zinc-400 dark:text-zinc-500">
          {t("projects.edited", {
            time: formatRelativeTime(locale, project.updatedAt),
          })}
        </p>
      </div>
    </div>
  );
}
