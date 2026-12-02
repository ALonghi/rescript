"use client";

import { Fragment, useCallback, useMemo, type ReactNode, type RefObject } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  ListChecks,
  Play,
  RefreshCcw,
  Repeat1,
  Repeat2,
  Scissors,
  Square,
  type LucideIcon,
} from "lucide-react";
import { useEditorStore, type RetakePreview } from "@/lib/store";
import type { RetakeKind, RetakeSuggestion } from "@/lib/retakes";
import { SignalBarsHigh, SignalBarsLow, SignalBarsMedium } from "../SignalBars";
import { useI18n } from "../I18nProvider";
import { toggleRetakePreview } from "./reviewCommands";
import {
  buildRetakePreview,
  RETAKE_CONFIDENCE_LABEL,
  RETAKE_KIND_LABEL,
  retakeConfidence,
  retakeReasonMessage,
  type RetakePreviewRole,
  type RetakePreviewText,
} from "./reviewModel";
import { RETAKE_KEEP_UNDERLINE } from "./retakeStyles";
import { CloseButton, FOCUS_RING, IconButton, Kbd, PRESS, ReviewButton } from "./reviewControls";

const KIND_ICON: Record<RetakeKind, LucideIcon> = {
  stutter: Repeat1,
  repeat: Repeat2,
  restart: RefreshCcw,
  retake: Clapperboard,
};

const CONFIDENCE_BARS = {
  high: SignalBarsHigh,
  medium: SignalBarsMedium,
  low: SignalBarsLow,
} as const;

/** Mirrors the transcript highlight: rose struck-through cut, emerald kept take. */
const RUN_CLASS: Record<RetakePreviewRole, string> = {
  context: "text-zinc-400 dark:text-zinc-500",
  cut: "rounded-[4px] bg-rose-100 px-0.5 text-rose-950 line-through decoration-rose-400 box-decoration-clone dark:bg-rose-400/25 dark:text-rose-50 dark:decoration-rose-300/80",
  keep: `text-zinc-900 dark:text-zinc-50 ${RETAKE_KEEP_UNDERLINE}`,
};

/** The word being heard while the suggestion is auditioned. */
const HEARD_CLASS: Record<RetakePreviewRole, string> = {
  context: "rounded-[3px] bg-zinc-200/80 text-zinc-700 dark:bg-zinc-600/70 dark:text-zinc-200",
  cut: "rounded-[3px] bg-rose-200 dark:bg-rose-400/40",
  keep: "rounded-[3px] bg-zinc-200/80 dark:bg-zinc-600/70",
};

/**
 * How much fits: everything; no reason line and a one-line preview; or, in a
 * pane barely taller than a button, just the actions (the transcript behind
 * still shows what they act on, and J / K still move).
 */
export type PanelDensity = "full" | "compact" | "tiny";

type Props = {
  density: PanelDensity;
  suggestion: RetakeSuggestion;
  /** 1-based. */
  position: number;
  total: number;
  dismissedCount: number;
  /** Knocked when J / K runs into either end. */
  counterRef: RefObject<HTMLSpanElement | null>;
  onStep: (delta: -1 | 1) => void;
  onCut: () => void;
  onSkip: () => void;
  onCutAll: () => void;
  onShowSkipped: () => void;
  onClose: () => void;
};

/** One suggestion: what it is, its cut set against the kept take, and the call. */
export default function RetakeSuggestionView({
  density,
  suggestion,
  position,
  total,
  dismissedCount,
  counterRef,
  onStep,
  onCut,
  onSkip,
  onCutAll,
  onShowSkipped,
  onClose,
}: Props) {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const preview = useMemo(() => buildRetakePreview(words, suggestion), [words, suggestion]);
  const reason = retakeReasonMessage(suggestion.reason);
  const reasonText = t(reason.key, reason.params);
  const confidence = retakeConfidence(suggestion.confidence);
  const confidenceText = t(RETAKE_CONFIDENCE_LABEL[confidence]);
  const KindIcon = KIND_ICON[suggestion.kind];
  const Bars = CONFIDENCE_BARS[confidence];

  return (
    <>
      <div className={`flex items-center gap-2 ${density === "tiny" ? "hidden" : ""}`}>
        <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-zinc-100 pr-2 pl-1.5 text-[11.5px] font-semibold text-zinc-700 dark:bg-zinc-700/60 dark:text-zinc-200">
          <KindIcon size={12} aria-hidden className="text-zinc-500 dark:text-zinc-400" />
          {t(RETAKE_KIND_LABEL[suggestion.kind])}
        </span>
        {/* Unsure ones are worth a listen before cutting, so they stand out. */}
        <span
          title={t("retakes.confidenceTitle", { level: confidenceText })}
          className={`flex min-w-0 items-center gap-1 text-[11px] font-medium ${
            confidence === "low"
              ? "text-amber-600 dark:text-amber-400"
              : "text-zinc-400 dark:text-zinc-500"
          }`}
        >
          <Bars size={12} className="shrink-0" />
          <span className="truncate">{confidenceText}</span>
        </span>
        <div className="ml-auto flex shrink-0 items-center">
          <IconButton
            label={t("retakes.previous")}
            shortcut="K"
            aria-keyshortcuts="K ArrowLeft"
            aria-disabled={position <= 1}
            onClick={() => onStep(-1)}
          >
            <ChevronLeft size={15} aria-hidden />
          </IconButton>
          <span
            ref={counterRef}
            className="min-w-[4.25rem] px-0.5 text-center text-[11.5px] font-medium tabular-nums text-zinc-500 dark:text-zinc-400"
          >
            {t("retakes.position", { index: position, total })}
          </span>
          <IconButton
            label={t("retakes.next")}
            shortcut="J"
            aria-keyshortcuts="J ArrowRight"
            aria-disabled={position >= total}
            onClick={() => onStep(1)}
          >
            <ChevronRight size={15} aria-hidden />
          </IconButton>
          <span aria-hidden className="mx-1 h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
          <CloseButton onClick={onClose} />
        </div>
      </div>

      {/* The preview below says the same thing, so phones skip the extra line. */}
      <p
        title={reasonText}
        className={`mt-2 truncate text-[12.5px] text-zinc-500 max-sm:hidden dark:text-zinc-400 ${
          density === "full" ? "" : "hidden"
        }`}
      >
        {reasonText}
      </p>

      {density !== "tiny" && (
        <PreviewText suggestionId={suggestion.id} preview={preview} oneLine={density === "compact"} />
      )}

      {/* Pinned to the bottom when the panel has to scroll (a short pane). */}
      <div
        className={`sticky bottom-0 z-10 flex items-center gap-2 bg-white/95 dark:bg-zinc-800/95 ${
          density === "tiny" ? "" : "mt-3"
        }`}
      >
        <div
          role="group"
          aria-label={t("retakes.listen")}
          className="flex shrink-0 items-center gap-0.5 rounded-[10px] bg-zinc-100 p-0.5 dark:bg-zinc-900/50"
        >
          <ListenButton
            suggestionId={suggestion.id}
            mode="original"
            name={t("retakes.playBefore")}
            title={`${t("retakes.playBeforeTitle")} (P)`}
            shortcut="P"
          >
            {t("retakes.before")}
          </ListenButton>
          <ListenButton
            suggestionId={suggestion.id}
            mode="result"
            name={t("retakes.playAfter")}
            title={`${t("retakes.playAfterTitle")} (⇧P)`}
            shortcut="Shift+P"
          >
            {t("retakes.after")}
          </ListenButton>
        </div>
        {/* Tiny panes drop the footer row; keep its main action here. */}
        {density === "tiny" && total > 1 && (
          <ReviewButton variant="quiet" title={t("retakes.cutAllTitle")} onClick={onCutAll}>
            <ListChecks size={13} aria-hidden />
            {t("retakes.cutAll", { count: total })}
          </ReviewButton>
        )}
        <div className="ml-auto flex items-center gap-1">
          <ReviewButton
            variant="secondary"
            title={`${t("retakes.skipTitle")} (D)`}
            aria-keyshortcuts="D"
            onClick={onSkip}
          >
            {t("retakes.skip")}
            <Kbd>D</Kbd>
          </ReviewButton>
          <ReviewButton
            variant="primary"
            className="pl-2.5"
            title={`${t("retakes.cutTitle")} (↵)`}
            aria-keyshortcuts="Enter A Delete"
            onClick={onCut}
          >
            <Scissors size={13} aria-hidden />
            {t("retakes.cut")}
            <Kbd inverted>↵</Kbd>
          </ReviewButton>
          {density === "tiny" && <CloseButton onClick={onClose} />}
        </div>
      </div>

      {density !== "tiny" && (total > 1 || dismissedCount > 0) && (
        <div className="mt-3 flex items-center gap-3 border-t border-zinc-100 pt-2 dark:border-zinc-700/60">
          {total > 1 && (
            <ReviewButton
              variant="quiet"
              className="-ml-1.5"
              title={t("retakes.cutAllTitle")}
              onClick={onCutAll}
            >
              <ListChecks size={13} aria-hidden />
              {t("retakes.cutAll", { count: total })}
            </ReviewButton>
          )}
          {dismissedCount > 0 && (
            <p className="ml-auto flex items-center gap-1 text-[12px] text-zinc-400 dark:text-zinc-500">
              <span>{t("retakes.skippedCount", { count: dismissedCount })}</span>
              <span aria-hidden>·</span>
              <ReviewButton
                variant="quiet"
                className="-mr-1.5"
                aria-label={t("retakes.showSkippedCount", { count: dismissedCount })}
                onClick={onShowSkipped}
              >
                {t("retakes.showSkipped")}
              </ReviewButton>
            </p>
          )}
        </div>
      )}
    </>
  );
}

/** Plays the suggestion with context, as recorded or as it would sound cut; stops it again. */
function ListenButton({
  suggestionId,
  mode,
  name,
  title,
  shortcut,
  children,
}: {
  suggestionId: string;
  mode: RetakePreview["mode"];
  /** Accessible name while idle; contains the visible label. */
  name: string;
  title: string;
  shortcut: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const hasMedia = useEditorStore((s) => s.videoEl !== null);
  const playing = useEditorStore(
    (s) => s.retakePreview?.id === suggestionId && s.retakePreview.mode === mode
  );
  const Icon = playing ? Square : Play;
  return (
    <button
      type="button"
      disabled={!hasMedia}
      aria-label={playing ? t("retakes.stop") : name}
      aria-keyshortcuts={shortcut}
      title={title}
      onClick={() => toggleRetakePreview(suggestionId, mode)}
      className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-9 ${PRESS} ${FOCUS_RING} ${
        playing
          ? "bg-white text-indigo-700 shadow-sm shadow-zinc-900/10 ring-1 ring-zinc-900/5 dark:bg-zinc-700 dark:text-indigo-300 dark:ring-white/5"
          : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100"
      }`}
    >
      <Icon size={playing ? 10 : 11} fill="currentColor" aria-hidden />
      {children}
      <Kbd>{shortcut === "P" ? "P" : "⇧P"}</Kbd>
    </button>
  );
}

/** The last shown word that has started by `time`, while it's still being heard. */
function heardWordId(preview: RetakePreviewText, time: number): number | null {
  let heard: number | null = null;
  for (const run of preview.runs) {
    for (const w of run.words) {
      if (!w) continue;
      if (w.start > time) return heard;
      heard = time < w.end + 0.15 ? w.id : null;
    }
  }
  return heard;
}

/**
 * The cut struck through next to the kept take, with a few words of context.
 * While the suggestion is auditioned, the word being heard lights up, so
 * "After" visibly jumps the struck words.
 */
function PreviewText({
  suggestionId,
  preview,
  oneLine = false,
}: {
  suggestionId: string;
  preview: RetakePreviewText;
  /** A short pane: one line, ellipsized. */
  oneLine?: boolean;
}) {
  const { t } = useI18n();
  const heardId = useEditorStore(
    useCallback(
      (s: ReturnType<typeof useEditorStore.getState>) =>
        s.retakePreview?.id === suggestionId ? heardWordId(preview, s.currentTime) : null,
      [suggestionId, preview]
    )
  );

  return (
    <p
      className={`mt-2 text-[14px] leading-6 break-words sm:text-[15px] sm:leading-7 ${
        oneLine ? "line-clamp-1" : "line-clamp-3 max-sm:line-clamp-2"
      }`}
    >
      {preview.leading && (
        <span aria-hidden className={RUN_CLASS.context}>
          …{" "}
        </span>
      )}
      {preview.runs.map((run, i) => {
        const content = run.words.map((w, j) => (
          <Fragment key={w ? w.id : `gap-${j}`}>
            {j > 0 && " "}
            {w ? (
              <span className={w.id === heardId ? HEARD_CLASS[run.role] : undefined}>{w.text}</span>
            ) : (
              "…"
            )}
          </Fragment>
        ));
        return (
          <Fragment key={`${run.role}-${i}`}>
            {i > 0 && " "}
            {run.role === "cut" ? (
              <>
                <span className="sr-only">{t("retakes.srCut")} </span>
                <del className={RUN_CLASS.cut}>{content}</del>
              </>
            ) : run.role === "keep" ? (
              <>
                <span className="sr-only">{t("retakes.srKeep")} </span>
                <span className={RUN_CLASS.keep}>{content}</span>
              </>
            ) : (
              <span className={RUN_CLASS.context}>{content}</span>
            )}
          </Fragment>
        );
      })}
      {preview.trailing && (
        <span aria-hidden className={RUN_CLASS.context}>
          {" "}…
        </span>
      )}
    </p>
  );
}
