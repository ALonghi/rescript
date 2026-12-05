"use client";

import { useId, useMemo, useState, type ComponentType } from "react";
import { ChevronDown, FoldHorizontal, Repeat2, Undo2, VolumeX, WandSparkles, Zap, type LucideIcon } from "lucide-react";
import { selectRetakeSuggestions, useEditorStore } from "@/lib/store";
import { findRemovedRetakeWordIds } from "@/lib/retakes";
import { findDeletedFillerWordIds, findFillerWordIds } from "@/lib/fillers";
import {
  findSilenceCuts,
  findSilenceRanges,
  MIN_SILENCE_DURATION,
} from "@/lib/silences";
import Popover, { PopoverContent, PopoverTrigger } from "./Popover";
import { useI18n } from "./I18nProvider";
import ShortenPauses from "./transcriptTools/ShortenPauses";
import { suggestedPauseCount } from "./transcriptTools/pauseSettings";
import type { MessageKey } from "@/lib/i18n";
import { labelled } from "@/lib/store/history";

/**
 * What every tool gets to work with: the targets it would act on, plus the
 * store actions that apply them. Computed once per render so `count` and `run`
 * can never disagree about what the tool is about to touch.
 */
type ToolContext = {
  fillerIds: number[];
  deletedFillerIds: number[];
  silenceRanges: ReturnType<typeof findSilenceRanges>;
  silenceCuts: ReturnType<typeof findSilenceCuts>;
  /** Pauses "Shorten pauses" would shorten at the settings it suggests. */
  longPauseCount: number;
  /** Retake suggestions still to review (not dismissed). */
  retakeCount: number;
  /** Retake suggestions skipped in the review, which it can bring back. */
  dismissedRetakeCount: number;
  removedRetakeIds: number[];
  openRetakeReview: () => void;
  restoreRetakes: () => void;
  deleteWords: (ids: number[]) => void;
  restoreWords: (ids: number[]) => void;
  cutRanges: (ranges: { start: number; end: number }[]) => void;
  restoreRanges: (ranges: { start: number; end: number }[]) => void;
};

type ToolDef = {
  key: string;
  labelKey: MessageKey;
  titleKey: MessageKey;
  Icon: LucideIcon;
  /** How much the tool would touch. Zero hides it from the menu entirely. */
  count: (ctx: ToolContext) => number;
  /** Keeps the tool in the menu at zero (shown without a count). */
  availableAtZero?: (ctx: ToolContext) => boolean;
} & (
  | { run: (ctx: ToolContext) => void }
  /** Opens beneath its row instead, with settings to adjust before it runs (and closes the menu). */
  | { Editor: ComponentType<{ id: string; open: boolean; onDone: () => void }> }
);

/** The bulk cleanups offered in the transcript's Tools menu, in menu order. */
const TOOLS: ToolDef[] = [
  {
    key: "remove-fillers",
    labelKey: "tools.removeFillers",
    titleKey: "tools.removeFillersTitle",
    Icon: WandSparkles,
    count: (ctx) => ctx.fillerIds.length,
    run: (ctx) => labelled("history.removeFillers", () => ctx.deleteWords(ctx.fillerIds)),
  },
  {
    key: "restore-fillers",
    labelKey: "tools.restoreFillers",
    titleKey: "tools.restoreFillersTitle",
    Icon: Undo2,
    count: (ctx) => ctx.deletedFillerIds.length,
    run: (ctx) => labelled("history.restoreFillers", () => ctx.restoreWords(ctx.deletedFillerIds)),
  },
  {
    key: "remove-silences",
    labelKey: "tools.removeSilences",
    titleKey: "tools.removeSilencesTitle",
    Icon: VolumeX,
    count: (ctx) => ctx.silenceRanges.length,
    run: (ctx) => labelled("history.removeSilences", () => ctx.cutRanges(ctx.silenceRanges)),
  },
  {
    key: "shorten-pauses",
    labelKey: "tools.shortenPauses",
    titleKey: "tools.shortenPausesTitle",
    Icon: FoldHorizontal,
    count: (ctx) => ctx.longPauseCount,
    Editor: ShortenPauses,
  },
  {
    key: "restore-silences",
    labelKey: "tools.restoreSilences",
    titleKey: "tools.restoreSilencesTitle",
    Icon: Undo2,
    count: (ctx) => ctx.silenceCuts.length,
    run: (ctx) => labelled("history.restoreSilences", () => ctx.restoreRanges(ctx.silenceCuts)),
  },
  {
    // Opens a review instead of cutting outright: retakes are judgment calls.
    key: "review-retakes",
    labelKey: "tools.reviewRetakes",
    titleKey: "tools.reviewRetakesTitle",
    Icon: Repeat2,
    count: (ctx) => ctx.retakeCount,
    // With only skipped ones left, the review is still the way back to them.
    availableAtZero: (ctx) => ctx.dismissedRetakeCount > 0,
    run: (ctx) => ctx.openRetakeReview(),
  },
  {
    key: "restore-retakes",
    labelKey: "tools.restoreRetakes",
    titleKey: "tools.restoreRetakesTitle",
    Icon: Undo2,
    count: (ctx) => ctx.removedRetakeIds.length,
    run: (ctx) => ctx.restoreRetakes(),
  },
];

/**
 * Collapses the bulk transcript cleanups behind one trigger. Tools with nothing
 * to do drop out, so the badge doubles as "how many cleanups are available
 * right now" — and the menu hides itself when that leaves none. Most tools run
 * on a press; one with settings to adjust first opens them beneath its row.
 */
export default function TranscriptToolsMenu() {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const duration = useEditorStore((s) => s.duration);
  const manualCuts = useEditorStore((s) => s.manualCuts);
  const deleteWords = useEditorStore((s) => s.deleteWords);
  const restoreWords = useEditorStore((s) => s.restoreWords);
  const cutRanges = useEditorStore((s) => s.cutRanges);
  const restoreRanges = useEditorStore((s) => s.restoreRanges);
  const retakeSuggestions = useEditorStore(selectRetakeSuggestions);
  const dismissedRetakeCount = useEditorStore((s) => s.dismissedRetakeIds.length);
  const openRetakeReview = useEditorStore((s) => s.openRetakeReview);
  const restoreRetakes = useEditorStore((s) => s.restoreRetakes);

  const [open, setOpen] = useState(false);
  const panelId = useId();

  const ctx = useMemo<ToolContext>(
    () => ({
      fillerIds: findFillerWordIds(words),
      deletedFillerIds: findDeletedFillerWordIds(words),
      silenceRanges: findSilenceRanges(words, duration, manualCuts),
      silenceCuts: findSilenceCuts(words, manualCuts),
      longPauseCount: suggestedPauseCount(words, duration, manualCuts),
      retakeCount: retakeSuggestions.length,
      dismissedRetakeCount,
      removedRetakeIds: findRemovedRetakeWordIds(words),
      openRetakeReview: () => openRetakeReview(),
      restoreRetakes,
      deleteWords,
      restoreWords,
      cutRanges,
      restoreRanges,
    }),
    [
      words,
      duration,
      manualCuts,
      retakeSuggestions,
      dismissedRetakeCount,
      openRetakeReview,
      restoreRetakes,
      deleteWords,
      restoreWords,
      cutRanges,
      restoreRanges,
    ]
  );

  const available = useMemo(
    () =>
      TOOLS.map((tool) => ({ tool, count: tool.count(ctx) })).filter(
        (t) => t.count > 0 || t.tool.availableAtZero?.(ctx)
      ),
    [ctx]
  );

  if (available.length === 0) return null;

  return (
    <Popover open={open} onOpenChange={setOpen} placement="bottom-end" backdrop>
      <div className="relative z-30 shrink-0">
        <PopoverTrigger>
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={panelId}
            // The retake review hands focus back here when it closes.
            data-transcript-tools-trigger
            title={t("tools.bulk")}
            onClick={() => setOpen((v) => !v)}
            className="flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-500 transition hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            <Zap size={14} />
            <span className="hidden sm:inline">{t("common.tools")}</span>
            <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[9px] font-medium tabular-nums text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">
              {available.length}
            </span>
          </button>
        </PopoverTrigger>

        <PopoverContent
          id={panelId}
          role="menu"
          aria-label={t("common.tools")}
          className="z-40 w-[15rem] overflow-hidden p-1.5"
        >
          {available.map(({ tool, count }) =>
            "Editor" in tool ? (
              // The panel stays mounted while closed: each opening starts
              // collapsed, at the settings suggested for the transcript as it is.
              <ExpandingTool
                key={open ? tool.key : `${tool.key}:closed`}
                tool={tool}
                count={count}
                onDone={() => setOpen(false)}
              />
            ) : (
              <button
                key={tool.key}
                type="button"
                role="menuitem"
                title={t(tool.titleKey, {
                  seconds: MIN_SILENCE_DURATION,
                })}
                onClick={() => {
                  tool.run(ctx);
                  setOpen(false);
                }}
                className={ROW}
              >
                <RowContent tool={tool} count={count} />
              </button>
            )
          )}
        </PopoverContent>
      </div>
    </Popover>
  );
}

const ROW =
  "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-zinc-700 transition hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-800/80";

function RowContent({ tool, count, expanded }: { tool: ToolDef; count: number; expanded?: boolean }) {
  const { t } = useI18n();
  return (
    <>
      <span className="shrink-0 text-zinc-400 dark:text-zinc-500">
        <tool.Icon size={14} />
      </span>
      <span className="flex-1">{t(tool.labelKey)}</span>
      {count > 0 && !expanded && (
        <span className="shrink-0 text-[11px] tabular-nums text-zinc-400 dark:text-zinc-500">{count}</span>
      )}
      {expanded !== undefined && (
        <ChevronDown
          size={14}
          aria-hidden
          className={`-mr-1 shrink-0 text-zinc-400 transition-transform duration-200 ease-out dark:text-zinc-500 ${expanded ? "rotate-180" : ""}`}
        />
      )}
    </>
  );
}

/** A tool whose row opens its settings beneath it (its count shows there, live, as they change). */
function ExpandingTool({
  tool,
  count,
  onDone,
}: {
  tool: Extract<ToolDef, { Editor: unknown }>;
  count: number;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const editorId = useId();
  return (
    <div>
      <button
        type="button"
        role="menuitem"
        aria-expanded={expanded}
        aria-controls={editorId}
        title={t(tool.titleKey)}
        onClick={() => setExpanded((v) => !v)}
        className={ROW}
      >
        <RowContent tool={tool} count={count} expanded={expanded} />
      </button>
      <tool.Editor id={editorId} open={expanded} onDone={onDone} />
    </div>
  );
}
