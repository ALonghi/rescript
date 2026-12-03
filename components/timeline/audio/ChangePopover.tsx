"use client";

import { useMemo, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Minus, Play, Plus, RotateCcw, Square, VolumeX } from "lucide-react";
import { selectKeepRanges } from "@/lib/audio/derived";
import { clampVolumeDb, VOLUME_MAX_DB, VOLUME_MIN_DB } from "@/lib/audio/regions";
import { formatTime } from "@/lib/edits";
import { useEditorStore } from "@/lib/store";
import { useAudition } from "@/hooks/useAudition";
import { LISTEN_LEAD_S, quoteRange } from "@/components/audio/audioModel";
import { useI18n } from "../../I18nProvider";
import { volumeKind } from "../audioMarks";
import AnchoredPopover, { INSET_FOCUS, PILL_BUTTON, POPOVER_FOCUS } from "./AnchoredPopover";
import { closeChange, findChangesControl, openChange, useAudioView } from "./audioView";
import {
  changesIn,
  levelOver,
  playedChanges,
  playedRange,
  targetKey,
  volumeTarget,
  type GroupTarget,
  type PlayedChange,
  type VolumeTarget,
} from "./changes";
import { KindIcon, levelText } from "./kinds";
import { STEP_KEYS, useGestureBracket } from "./useGestureBracket";

const SPAN_DB = VOLUME_MAX_DB - VOLUME_MIN_DB;
const pct = (db: number) => ((db - VOLUME_MIN_DB) / SPAN_DB) * 100;

const QUIET_BUTTON = `${PILL_BUTTON} text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-700 dark:hover:text-zinc-50`;
const STEP_BUTTON = `flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-zinc-100 text-zinc-700 transition-[background-color,scale] duration-150 ease-out hover:bg-zinc-200 motion-safe:active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:size-9 dark:bg-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-600 ${POPOVER_FOCUS}`;

const findOpenMark = () => document.querySelector<HTMLElement>("[data-audio-open]");

/**
 * The actions on a volume change, hanging from its mark (`data-audio-open`):
 * its level (−/+ a decibel, or the slider), Mute, Listen and Reset. A mark
 * gathering changes lists them to pick one. Every edit sets the change's
 * own extent, so it holds through a drag that passes 0 dB; a drag, or a
 * burst of key presses, is one undo step.
 */
export default function ChangePopover() {
  const { t } = useI18n();
  const target = useAudioView((s) => s.target);
  const opener = useAudioView((s) => s.opener);
  const back = useAudioView((s) => s.back);
  const regions = useEditorStore((s) => s.volumeRegions);
  const keep = useEditorStore(selectKeepRanges);
  const group = useMemo(
    () => (target?.kind === "group" ? changesIn(playedChanges(regions, keep), target) : []),
    [target, regions, keep]
  );
  if (!target) return null;

  const label =
    target.kind === "volume" ? t("audio.timeline.volumeTitle") : t("audio.timeline.groupTitle", { count: group.length });
  const key = targetKey(target);
  return (
    <AnchoredPopover
      key={key}
      label={label}
      findAnchor={findOpenMark}
      opener={opener}
      fallbackFocus={findChangesControl}
      onClose={closeChange}
      focusSelector={target.kind === "volume" ? "input[type=range]" : undefined}
    >
      {target.kind === "volume" ? (
        <VolumeView key={key} target={target} back={back} />
      ) : (
        <GroupView target={target} changes={group} title={label} />
      )}
    </AnchoredPopover>
  );
}

function VolumeView({ target, back }: { target: VolumeTarget; back: GroupTarget | null }) {
  const { t } = useI18n();
  const regions = useEditorStore((s) => s.volumeRegions);
  const words = useEditorStore((s) => s.words);
  const keep = useEditorStore(selectKeepRanges);
  const gesture = useGestureBracket();
  const { playing, toggle } = useAudition(`timeline:${target.start}`);

  const level = levelOver(regions, target);
  const kind = volumeKind(level);
  const text = levelText(level, t);
  const quote = useMemo(() => quoteRange(words, keep, target.start, target.end), [words, keep, target]);
  const played = playedRange(target.start, target.end, keep);

  const set = (gainDb: number, muted: boolean) =>
    useEditorStore.getState().setRangeVolume(target, { gainDb: clampVolumeDb(gainDb), muted });
  // A button press is its own undo step, even straight after a key burst.
  const press = (gainDb: number, muted: boolean) => {
    gesture.end();
    set(gainDb, muted);
  };
  // Reset takes the change, and its mark, away: the popover goes with them.
  const reset = () => {
    press(0, false);
    closeChange();
    findChangesControl()?.focus({ preventScroll: true });
  };
  // The editor's ⌘Z skips inputs, which a range counts as: undo from here.
  const onSliderKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      gesture.end();
      const s = useEditorStore.getState();
      if (e.shiftKey) s.redo();
      else s.undo();
      return;
    }
    if (STEP_KEYS.has(e.key)) gesture.begin();
  };

  const zero = pct(0);
  const at = pct(level.gainDb);

  return (
    <>
      {back && (
        <button
          type="button"
          onClick={() => openChange(back, useAudioView.getState().opener)}
          className={`-mt-1 mb-1.5 flex cursor-pointer items-center gap-0.5 rounded text-[11.5px] font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 ${POPOVER_FOCUS}`}
        >
          <ChevronLeft size={13} aria-hidden />
          {t("audio.timeline.back")}
        </button>
      )}
      <div className="flex items-center gap-2">
        <span
          className={`flex size-6 shrink-0 items-center justify-center rounded-full ${
            kind === "louder"
              ? "bg-indigo-500 text-white dark:bg-indigo-400 dark:text-zinc-900"
              : "bg-zinc-100 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-200"
          }`}
        >
          {kind ? <KindIcon kind={kind} bleep={level.bleep} size={13} /> : <span className="size-1.5 rounded-full bg-current" />}
        </span>
        <span className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{t("audio.timeline.volumeTitle")}</span>
        <span
          aria-live="polite"
          className={`ml-auto text-[13px] font-semibold tabular-nums ${
            kind ? "text-indigo-700 dark:text-indigo-300" : "text-zinc-400 dark:text-zinc-500"
          }`}
        >
          {text}
        </span>
      </div>
      {/* What it covers: its words, or for a change over a pause, when it is. */}
      <p className="mt-1 truncate text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">
        {quote ? `“${quote}”` : `${formatTime(target.start)} – ${formatTime(target.end)}`}
      </p>

      <div className={`mt-2.5 flex items-center gap-2 transition-opacity duration-150 ${level.muted ? "opacity-50" : ""}`}>
        <button
          type="button"
          aria-label={t("audio.timeline.quieter1")}
          title={t("audio.timeline.quieter1")}
          disabled={!level.muted && level.gainDb <= VOLUME_MIN_DB}
          onClick={() => press(level.gainDb - 1, false)}
          className={STEP_BUTTON}
        >
          <Minus size={13} aria-hidden />
        </button>
        <div className="relative min-w-0 flex-1">
          <span
            aria-hidden
            className="pointer-events-none absolute top-0.5 h-1.5 w-px -translate-x-1/2 bg-zinc-300 dark:bg-zinc-600"
            style={{ left: `calc(7px + (100% - 14px) * ${zero / 100})` }}
          />
          <input
            type="range"
            min={VOLUME_MIN_DB}
            max={VOLUME_MAX_DB}
            step={1}
            value={level.gainDb}
            aria-label={t("audio.timeline.slider")}
            aria-valuetext={text}
            onPointerDown={gesture.begin}
            onKeyDown={onSliderKeyDown}
            onKeyUp={(e) => STEP_KEYS.has(e.key) && gesture.endSoon()}
            onBlur={gesture.end}
            onChange={(e) => set(Number(e.target.value), false)}
            className="caption-range volume-range block w-full"
            style={{ "--from": `${Math.min(zero, at)}%`, "--to": `${Math.max(zero, at)}%` } as CSSProperties}
          />
        </div>
        <button
          type="button"
          aria-label={t("audio.timeline.louder1")}
          title={t("audio.timeline.louder1")}
          disabled={!level.muted && level.gainDb >= VOLUME_MAX_DB}
          onClick={() => press(level.gainDb + 1, false)}
          className={STEP_BUTTON}
        >
          <Plus size={13} aria-hidden />
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1">
        <button
          type="button"
          aria-pressed={level.muted}
          title={t("audio.timeline.muteTitle")}
          onClick={() => press(level.gainDb, !level.muted)}
          className={`${PILL_BUTTON} ${
            level.muted
              ? "bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
              : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-600"
          }`}
        >
          <VolumeX size={13} aria-hidden />
          {t("audio.timeline.mute")}
        </button>
        {kind && (
          <button type="button" title={t("audio.timeline.resetTitle")} onClick={reset} className={`${QUIET_BUTTON} px-2.5`}>
            <RotateCcw size={12} aria-hidden />
            {t("audio.timeline.reset")}
          </button>
        )}
        <button
          type="button"
          aria-pressed={playing}
          disabled={!played}
          onClick={() => played && toggle(Math.max(0, played.start - LISTEN_LEAD_S), played.end)}
          className={`${QUIET_BUTTON} ml-auto text-zinc-700 dark:text-zinc-200`}
        >
          {playing ? <Square size={10} fill="currentColor" aria-hidden /> : <Play size={11} fill="currentColor" aria-hidden />}
          {playing ? t("audio.stop") : t("audio.listen")}
        </button>
      </div>
      {level.muted && (
        <p className="mt-2 text-[11px] leading-4 text-zinc-500 dark:text-zinc-400">
          {t(level.bleep ? "audio.volume.bleepTitle" : "audio.timeline.mutedHelp")}
        </p>
      )}
    </>
  );
}

/** A mark gathering changes: each of them, to pick one. */
function GroupView({ target, changes, title }: { target: GroupTarget; changes: PlayedChange[]; title: string }) {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const keep = useEditorStore(selectKeepRanges);
  return (
    <>
      <p className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{title}</p>
      <ul className="-mx-1.5 mt-1.5 space-y-0.5">
        {changes.map(({ region, kind }) => (
          <li key={region.id}>
            <button
              type="button"
              onClick={() => openChange(volumeTarget(region), useAudioView.getState().opener, target)}
              className={`flex w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors duration-150 hover:bg-zinc-100 dark:hover:bg-zinc-700/70 ${INSET_FOCUS}`}
            >
              <span className="flex w-[4.5rem] shrink-0 items-center gap-1 text-[12px] font-semibold tabular-nums text-zinc-800 dark:text-zinc-100">
                <KindIcon kind={kind} bleep={region.bleep} size={12} />
                {levelText(region, t)}
              </span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-500 dark:text-zinc-400">
                {quoteRange(words, keep, region.start, region.end) ?? "…"}
              </span>
              <ChevronRight size={13} aria-hidden className="shrink-0 text-zinc-400" />
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
