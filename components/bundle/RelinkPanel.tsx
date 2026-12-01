"use client";

import type { ReactNode } from "react";
import { CircleCheck, FileX, Info, Link2, Loader2, TriangleAlert } from "lucide-react";
import { formatTime } from "@/lib/edits";
import type { MessageKey, Translate, UiLocale } from "@/lib/i18n";
import type { BundleManifest, MediaIdentityCheck } from "@/lib/projectBundle";
import { formatBytes } from "@/lib/projectLibrary";
import { BundleNote, LINK_BUTTON } from "./ProjectBundleParts";

/** The media picked for a project-only bundle, and what checking it found. */
export type Relink =
  | { status: "none" }
  | { status: "checking"; file: File }
  | { status: "checked"; file: File; check: MediaIdentityCheck }
  /** The check itself failed; the file may still be right. */
  | { status: "unverified"; file: File }
  /** Not video or audio at all. */
  | { status: "invalid"; file: File };

/** The headline for each relink verdict. */
export const VERDICT_TITLE = {
  match: "bundle.relinkMatch",
  renamed: "bundle.relinkRenamed",
  mismatch: "bundle.relinkMismatch",
} as const satisfies Record<MediaIdentityCheck["verdict"], MessageKey>;

/**
 * A project-only bundle's media: why it's needed, what it should be, and how
 * the picked file compares — a match, the same file renamed (fine), or
 * probably the wrong one (what differs, and the choice to go ahead anyway).
 */
export default function RelinkPanel({
  manifest,
  relink,
  disabled,
  locale,
  t,
  onChange,
}: {
  manifest: BundleManifest;
  relink: Relink;
  disabled: boolean;
  locale: UiLocale;
  t: Translate;
  onChange: () => void;
}) {
  const expected = manifest.media;
  const duration = manifest.project.duration;
  return (
    <div className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
      <div className="flex items-start gap-2.5">
        <Link2 size={15} aria-hidden className="mt-0.5 shrink-0 text-zinc-400 dark:text-zinc-500" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-zinc-800 dark:text-zinc-100">
            {t("bundle.mediaNotIncluded")}
          </p>
          <p className="mt-0.5 break-words text-[12.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t("bundle.relinkHelp", { name: expected.name })}
          </p>
          <p className="mt-1 text-[12px] tabular-nums text-zinc-400 dark:text-zinc-500">
            {formatBytes(expected.size, locale)}
            {duration > 0 ? ` · ${formatTime(duration)}` : ""}
          </p>
        </div>
      </div>
      {relink.status !== "none" && (
        <div className="mt-3">
          <RelinkResult
            relink={relink}
            projectName={manifest.project.name}
            disabled={disabled}
            locale={locale}
            t={t}
            onChange={onChange}
          />
        </div>
      )}
    </div>
  );
}

function RelinkResult({
  relink,
  projectName,
  disabled,
  locale,
  t,
  onChange,
}: {
  relink: Exclude<Relink, { status: "none" }>;
  projectName: string;
  disabled: boolean;
  locale: UiLocale;
  t: Translate;
  onChange: () => void;
}) {
  const change = (
    <button type="button" onClick={onChange} disabled={disabled} className={LINK_BUTTON}>
      {t("bundle.change")}
    </button>
  );

  if (relink.status === "checking") {
    return (
      <FileRow icon={Loader2} spin name={relink.file.name}>
        {t("bundle.checkingMedia")}
      </FileRow>
    );
  }
  if (relink.status === "invalid") {
    return (
      <BundleNote tone="error" icon={FileX}>
        <span className="block truncate font-medium">{relink.file.name}</span>
        {t("bundle.error.media-unsupported")}
      </BundleNote>
    );
  }
  if (relink.status === "unverified") {
    return (
      <FileRow icon={Info} name={relink.file.name} action={change}>
        {t("bundle.relinkUnverified")}
      </FileRow>
    );
  }

  const { check } = relink;
  if (check.verdict === "match") {
    return (
      <FileRow icon={CircleCheck} name={relink.file.name} action={change}>
        {t("bundle.relinkMatch")}
      </FileRow>
    );
  }
  if (check.verdict === "renamed") {
    return (
      <FileRow icon={CircleCheck} name={relink.file.name} action={change}>
        <span className="block">{t("bundle.relinkRenamed")}</span>
        <span className="block">{t("bundle.relinkRenamedHelp", { name: projectName })}</span>
      </FileRow>
    );
  }

  const differences: string[] = [];
  if (!check.size) {
    differences.push(t("bundle.diffSize", sizePair(check.actual.size, check.expected.size, locale)));
  }
  if (check.duration === false && check.actual.duration !== null) {
    differences.push(
      t("bundle.diffDuration", {
        actual: formatTime(check.actual.duration),
        expected: formatTime(check.expected.duration),
      })
    );
  }
  if (check.content === false) differences.push(t("bundle.diffContent"));
  return (
    <BundleNote tone="warning" icon={TriangleAlert}>
      <span className="block font-medium">{t("bundle.relinkMismatch")}</span>
      <span className="block truncate opacity-80">{relink.file.name}</span>
      {differences.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-4 tabular-nums">
          {differences.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <span className="mt-1 block opacity-80">{t("bundle.relinkMismatchHelp")}</span>
    </BundleNote>
  );
}

/** Two sizes for a comparison, exact when rounding would make them look the same. */
function sizePair(actual: number, expected: number, locale: string) {
  const a = formatBytes(actual, locale);
  const b = formatBytes(expected, locale);
  if (a !== b) return { actual: a, expected: b };
  const exact = new Intl.NumberFormat(locale, { style: "unit", unit: "byte", unitDisplay: "long" });
  return { actual: exact.format(actual), expected: exact.format(expected) };
}

/** The picked media file and what the check said about it. */
function FileRow({
  icon: Icon,
  spin = false,
  name,
  action,
  children,
}: {
  icon: typeof Info;
  spin?: boolean;
  name: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2.5 rounded-lg bg-zinc-50 px-3 py-2.5 transition-opacity duration-200 ease-out starting:opacity-0 dark:bg-zinc-800/60">
      <Icon
        size={14}
        aria-hidden
        className={`mt-[3px] shrink-0 text-zinc-500 dark:text-zinc-400 ${spin ? "animate-spin" : ""}`}
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[12.5px] font-medium text-zinc-800 dark:text-zinc-100">{name}</p>
        <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
          {children}
        </div>
      </div>
      {action && <div className="-mr-1 shrink-0">{action}</div>}
    </div>
  );
}
