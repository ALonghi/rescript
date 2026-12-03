"use client";

import { useRef, type ReactNode } from "react";
import {
  AudioLines,
  Check,
  Gauge,
  Headphones,
  Play,
  Sparkles,
  Square,
  TriangleAlert,
  Undo2,
  VolumeOff,
  Wind,
} from "lucide-react";
import { selectAudioCheck, selectOneSided, selectPauseNoise } from "@/lib/audio/cleanupDerived";
import { selectLevelingPassages, selectLoudness } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import { useAudioPanel } from "@/hooks/useAudioPanel";
import { useAudition } from "@/hooks/useAudition";
import { useI18n } from "../I18nProvider";
import { FOCUS_RING } from "../captions/controls";
import { analysisState, audioLead, enhancedLines, type SuggestionCopy } from "./audioModel";
import { cleanupLines, clippingAdvice, leadItemCopy, selectLeadItems, type LeadItem } from "./cleanupModel";

const PRESS = "transition-[background-color,color,box-shadow,scale] duration-150 ease-out motion-safe:active:scale-[0.97]";
/** Each state rises in as it replaces the last. */
const ENTER =
  "transition-[opacity,translate] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] starting:opacity-0 motion-safe:starting:translate-y-1";

/** Switch fixes on, remembering the settings before the first, for Undo. */
function apply(items: readonly LeadItem[]) {
  const s = useEditorStore.getState();
  const panel = useAudioPanel.getState();
  if (!panel.beforeEnhance) panel.rememberBeforeEnhance(s.audioSettings);
  for (const item of items) {
    if (item.kind === "centre" || item.kind === "denoise") s.applyAudioFix(item.fix);
    else s.applyAudioSuggestion(item);
  }
}

function undoEnhance() {
  const before = useAudioPanel.getState().beforeEnhance;
  if (!before) return;
  const s = useEditorStore.getState();
  s.setLevelingEnabled(before.leveling.enabled);
  s.setLevelingAmount(before.leveling.amount);
  s.setLoudnessTarget(before.loudnessTarget);
  s.setCentre(before.cleanup.centre);
  s.setDenoise(before.cleanup.denoise);
  s.setClarity(before.cleanup.clarity);
  useAudioPanel.getState().rememberBeforeEnhance(null);
}

const ICONS = { level: AudioLines, loudness: Gauge, centre: Headphones, noise: Wind } as const;

/**
 * What the audio panel leads with: what the recording needs, one press away
 * ("Enhance voice" does all of it) — a voice on one side, background noise
 * (with the pause noise reduction learned from, a press from being heard),
 * uneven or off-target levels (with the reason in numbers) — and, when it
 * clipped, one line of advice, as nothing here repairs that. Once nothing is
 * left to fix, it says in one line what the tools do to this recording; Undo
 * puts back what Enhance changed (settings aren't ⌘Z steps). Announced
 * politely as it changes.
 */
export default function AudioLead() {
  const { t } = useI18n();
  const items = useEditorStore(selectLeadItems);
  const clipped = useEditorStore((s) => clippingAdvice(selectAudioCheck(s)));
  const oneSided = useEditorStore((s) => selectOneSided(s) !== null);
  const noise = useEditorStore(selectPauseNoise);
  const settings = useEditorStore((s) => s.audioSettings);
  const analysis = useEditorStore(analysisState);
  const passages = useEditorStore(selectLevelingPassages);
  const readout = useEditorStore(selectLoudness);
  const canUndo = useAudioPanel((s) => s.beforeEnhance !== null);
  const rootRef = useRef<HTMLDivElement>(null);
  const lead = audioLead(analysis, items, settings);

  // The pressed button goes away with the state it was in: keep focus here.
  const run = (action: () => void) => {
    action();
    requestAnimationFrame(() => rootRef.current?.focus({ preventScroll: true }));
  };

  let body: ReactNode;
  if (lead.kind === "suggest") {
    const copies = lead.suggestions.map((item) => leadItemCopy(item, readout.currentLufs));
    const several = copies.length > 1;
    body = (
      <div className="rounded-xl bg-gradient-to-b from-indigo-50 to-indigo-50/40 p-1 ring-1 ring-indigo-600/10 ring-inset dark:from-indigo-400/[0.13] dark:to-indigo-400/[0.05] dark:ring-indigo-400/15">
        <ul className="space-y-1">
          {copies.map((copy, i) => (
            <SuggestionItem
              key={copy.id}
              copy={copy}
              primary={!several}
              onApply={() => run(() => apply([lead.suggestions[i]]))}
            />
          ))}
        </ul>
        {several && (
          <button
            type="button"
            data-audio-primary=""
            onClick={() => run(() => apply(lead.suggestions))}
            className={`mt-1 flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-indigo-600 text-[13px] font-semibold text-white shadow-sm shadow-indigo-900/20 hover:bg-indigo-500 pointer-coarse:h-11 dark:bg-indigo-500 dark:hover:bg-indigo-400 ${PRESS} ${FOCUS_RING}`}
          >
            <Sparkles size={14} aria-hidden />
            {t("audio.lead.enhance")}
          </button>
        )}
      </div>
    );
  } else if (lead.kind === "enhanced") {
    const lines = [...cleanupLines(settings.cleanup, oneSided, noise), ...enhancedLines(settings, passages, readout)];
    body = (
      <StatusCard
        tone="success"
        icon={<Check size={14} strokeWidth={2.5} aria-hidden />}
        title={t("audio.lead.enhancedTitle")}
        action={canUndo ? <UndoButton onUndo={() => run(undoEnhance)} /> : null}
      >
        {lines.map((line) => t(line.key, line.params)).join(" · ")}
      </StatusCard>
    );
  } else if (lead.kind === "balanced") {
    body = (
      <StatusCard tone="neutral" icon={<Check size={14} strokeWidth={2.5} aria-hidden />} title={t("audio.lead.balancedTitle")} />
    );
  } else if (lead.kind === "pending") {
    body = (
      <StatusCard
        tone="neutral"
        icon={<AudioLines size={14} aria-hidden className="motion-safe:animate-pulse" />}
        title={t("audio.lead.pendingTitle")}
      />
    );
  } else if (lead.kind === "failed") {
    body = (
      <StatusCard tone="neutral" icon={<TriangleAlert size={14} aria-hidden />} title={t("audio.lead.failedTitle")} />
    );
  } else {
    body = (
      <StatusCard tone="neutral" icon={<VolumeOff size={14} aria-hidden />} title={t("audio.lead.noneTitle")} />
    );
  }

  return (
    <div ref={rootRef} tabIndex={-1} aria-live="polite" className="outline-none">
      <div key={lead.kind} className={ENTER}>
        {body}
      </div>
      {clipped && analysis === "ready" && (
        <p className="mt-2 flex items-start gap-1.5 px-1 text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">
          <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0 text-amber-500 dark:text-amber-400" />
          {t("audio.check.clipping")}
        </p>
      )}
    </div>
  );
}

function SuggestionItem({
  copy,
  primary,
  onApply,
}: {
  copy: SuggestionCopy;
  /** The only suggestion: its button is the panel's main action. */
  primary: boolean;
  onApply: () => void;
}) {
  const { t } = useI18n();
  const Icon = ICONS[copy.icon];
  return (
    <li className="flex gap-2.5 rounded-lg bg-white/85 p-2.5 shadow-sm shadow-indigo-950/[0.04] dark:bg-zinc-900/70 dark:shadow-none">
      <span className="mt-px flex size-7 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-300">
        <Icon size={14} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-zinc-900 dark:text-zinc-50">{t(copy.title)}</p>
        <p className="mt-0.5 text-[12px] leading-[1.35] text-zinc-600 dark:text-zinc-300">
          {t(copy.body, copy.bodyParams)}
        </p>
        <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
          {copy.listen && <ListenButton id={copy.id} range={copy.listen} />}
          <button
            type="button"
            data-audio-primary={primary ? "" : undefined}
            onClick={onApply}
            className={`flex h-7 cursor-pointer items-center rounded-full px-3 text-[12px] font-semibold pointer-coarse:h-9 ${PRESS} ${FOCUS_RING} ${
              primary
                ? "bg-indigo-600 text-white shadow-sm shadow-indigo-900/20 hover:bg-indigo-500 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                : "bg-indigo-50 text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-400/15 dark:text-indigo-200 dark:hover:bg-indigo-400/25"
            }`}
          >
            {t(copy.action, copy.actionParams)}
          </button>
        </div>
      </div>
    </li>
  );
}

/** Hear the stretch a suggestion is about, before deciding. */
function ListenButton({ id, range }: { id: string; range: { start: number; end: number } }) {
  const { t } = useI18n();
  const { playing, toggle } = useAudition(`suggestion:${id}`);
  return (
    <button
      type="button"
      aria-pressed={playing}
      onClick={() => toggle(range.start, range.end)}
      className={`mr-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-full pr-2.5 pl-2 text-[12px] font-medium text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 pointer-coarse:h-9 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-50 ${PRESS} ${FOCUS_RING}`}
    >
      {playing ? <Square size={10} fill="currentColor" aria-hidden /> : <Play size={11} fill="currentColor" aria-hidden />}
      {playing ? t("audio.stop") : t("audio.listen")}
    </button>
  );
}

function UndoButton({ onUndo }: { onUndo: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onUndo}
      title={t("audio.lead.undoTitle")}
      className={`ml-auto flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-zinc-500 hover:bg-zinc-900/5 hover:text-zinc-900 pointer-coarse:h-9 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-50 ${PRESS} ${FOCUS_RING}`}
    >
      <Undo2 size={12} aria-hidden />
      {t("audio.lead.undo")}
    </button>
  );
}

function StatusCard({
  tone,
  icon,
  title,
  action = null,
  children,
}: {
  tone: "success" | "neutral";
  icon: ReactNode;
  title: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div
      className={`flex gap-2.5 rounded-xl p-3 ${
        tone === "success"
          ? "bg-emerald-50/80 ring-1 ring-emerald-600/10 ring-inset dark:bg-emerald-400/[0.07] dark:ring-emerald-400/15"
          : "bg-zinc-50 dark:bg-zinc-800/50"
      }`}
    >
      <span
        className={`flex size-7 shrink-0 items-center justify-center rounded-full ${
          tone === "success"
            ? "bg-emerald-100 text-emerald-600 dark:bg-emerald-400/15 dark:text-emerald-300"
            : "bg-zinc-200/70 text-zinc-500 dark:bg-zinc-700/70 dark:text-zinc-400"
        }`}
      >
        {icon}
      </span>
      <div className={`min-w-0 flex-1 ${children ? "pt-0.5" : "self-center"}`}>
        <div className="flex items-center gap-2">
          <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">{title}</p>
          {action}
        </div>
        {children && <p className="mt-0.5 text-[12px] leading-[1.35] text-zinc-600 dark:text-zinc-300">{children}</p>}
      </div>
    </div>
  );
}
