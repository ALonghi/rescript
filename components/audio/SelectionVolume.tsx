"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { FloatingPortal } from "@floating-ui/react";
import { Asterisk, Play, RotateCcw, Square, Volume1, Volume2, VolumeX } from "lucide-react";
import { selectPauseNoise } from "@/lib/audio/cleanupDerived";
import type { MuteFill } from "@/lib/audio/cleanupSettings";
import { selectionSpans, volumeOfSpans, VOLUME_MAX_DB, VOLUME_MIN_DB, type VolumeChange } from "@/lib/audio/regions";
import { useEditorStore } from "@/lib/store";
import { useAudition } from "@/hooks/useAudition";
import { useWordAnchorFloating } from "@/hooks/useWordAnchorFloating";
import { useI18n } from "../I18nProvider";
import { FOCUS_RING, Segmented } from "../captions/controls";
import { clockTime, volumeReading, type VolumeReading } from "./audioModel";
import { roomToneAvailable } from "./cleanupModel";

/** The selection's spans and the volume they have now. */
function useSelectionVolume(wordIds: number[]) {
  const words = useEditorStore((s) => s.words);
  const duration = useEditorStore((s) => s.duration);
  const regions = useEditorStore((s) => s.volumeRegions);
  const spans = useMemo(() => selectionSpans(words, wordIds, duration), [words, wordIds, duration]);
  const level = useMemo(() => volumeOfSpans(regions, spans), [regions, spans]);
  return { spans, level };
}

function LevelIcon({ level, size }: { level: VolumeChange & { mixed: boolean }; size: number }) {
  if (level.muted && !level.mixed) {
    return level.bleep ? <Asterisk size={size} aria-hidden /> : <VolumeX size={size} aria-hidden />;
  }
  return level.gainDb > 0 ? <Volume2 size={size} aria-hidden /> : <Volume1 size={size} aria-hidden />;
}

const READING_KEY = {
  muted: "audio.muted",
  bleeped: "audio.bleeped",
  mixed: "audio.volume.mixed",
  original: "audio.volume.original",
} as const;

function useReadingText() {
  const { t } = useI18n();
  return (reading: VolumeReading) => (reading.kind === "gain" ? reading.text : t(READING_KEY[reading.kind]));
}

/** The selection toolbar's Volume button, showing the selection's level once it has one. */
export function SelectionVolumeButton({ wordIds, onClick }: { wordIds: number[]; onClick: () => void }) {
  const { t } = useI18n();
  const { level } = useSelectionVolume(wordIds);
  const reading = volumeReading(level);
  const readingText = useReadingText();
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-700"
    >
      <LevelIcon level={level} size={13} />
      {t("audio.volume.title")}
      {reading.kind !== "original" && (
        <span className="rounded-full bg-indigo-50 px-1.5 text-[10.5px] font-semibold tabular-nums text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300">
          {readingText(reading)}
        </span>
      )}
    </button>
  );
}

/** Key presses closer together than this are one adjustment (one undo step). */
const KEY_BURST_MS = 700;

/**
 * One undo step per slider drag or burst of key presses: the store's edit
 * gesture brackets every change in between. Always closed again — on
 * release (after a burst's pause, for keys), on blur, and if the popover goes
 * away mid-drag.
 */
function useGestureBracket() {
  const active = useRef(false);
  const timer = useRef(0);
  const begin = useCallback(() => {
    window.clearTimeout(timer.current);
    if (active.current) return;
    active.current = true;
    useEditorStore.getState().beginGesture();
  }, []);
  const end = useCallback(() => {
    window.clearTimeout(timer.current);
    if (!active.current) return;
    active.current = false;
    useEditorStore.getState().endGesture();
  }, []);
  const endSoon = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(end, KEY_BURST_MS);
  }, [end]);
  useEffect(() => {
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      end();
    };
  }, [end]);
  return { begin, end, endSoon };
}

const STEP_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);
const SPAN_DB = VOLUME_MAX_DB - VOLUME_MIN_DB;
const pct = (db: number) => ((db - VOLUME_MIN_DB) / SPAN_DB) * 100;

/**
 * Volume for the selected words, anchored over them: a −24…+12 dB slider
 * (filled from 0 dB, so up and down read at a glance), Mute (the sound goes,
 * the time and video stay), Bleep (a tone over the mute), Reset beside the
 * reading, and Listen. A plain mute offers what fills it: room tone (the
 * default: the room's own sound, looped from the pause noise reduction
 * learns from) or silence. Changes apply as you go — the preview plays them
 * — and each drag, burst of key presses or button press is one undo step.
 */
export function SelectionVolumePopover({
  wordIds,
  containerRef,
  onClose,
}: {
  wordIds: number[];
  containerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { spans, level } = useSelectionVolume(wordIds);
  const setWordsVolume = useEditorStore((s) => s.setWordsVolume);
  const setWordsBleeped = useEditorStore((s) => s.setWordsBleeped);
  const panelRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLInputElement>(null);
  const gesture = useGestureBracket();
  // Keyed by what's selected: another selection's Listen is a different
  // stretch, so it shows "Listen" and plays its own words rather than
  // reading (and stopping) one still playing from an earlier selection.
  const { playing, toggle } = useAudition(
    `selection:${spans.map((r) => `${r.start.toFixed(3)}-${r.end.toFixed(3)}`).join(",")}`
  );
  const reading = volumeReading(level);
  const readingText = useReadingText();
  const { setFloating, floatingStyles } = useWordAnchorFloating({
    open: true,
    wordIds,
    containerRef,
    placement: "top",
    offsetMain: 8,
  });

  useEffect(() => {
    const id = window.setTimeout(() => sliderRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, []);

  useEffect(() => {
    const onPointer = (e: MouseEvent) => {
      if (!panelRef.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const apply = (gainDb: number, muted: boolean) => setWordsVolume(wordIds, { gainDb, muted });
  // A button press is its own undo step, even straight after a key burst.
  const press = (gainDb: number, muted: boolean) => {
    gesture.end();
    apply(gainDb, muted);
  };

  // The editor's ⌘Z skips text fields, which a range input counts as; undo
  // from the slider here, so a drag can be taken back without leaving it.
  const onPanelKeyDown = (e: ReactKeyboardEvent) => {
    if (e.target !== sliderRef.current) return;
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
    e.preventDefault();
    gesture.end();
    const s = useEditorStore.getState();
    if (e.shiftKey) s.redo();
    else s.undo();
  };

  const zero = pct(0);
  const at = pct(level.gainDb);
  const range = { start: spans[0]?.start ?? 0, end: spans[spans.length - 1]?.end ?? 0 };
  const changed = reading.kind !== "original";
  const muted = reading.kind === "muted";
  const bleeped = reading.kind === "bleeped";

  return (
    <FloatingPortal>
      <div
        ref={(node: HTMLDivElement | null) => {
          panelRef.current = node;
          setFloating(node);
        }}
        role="dialog"
        aria-label={t("audio.volume.title")}
        data-own-space=""
        onKeyDown={onPanelKeyDown}
        className="z-40 w-72 max-w-[calc(100vw-16px)] rounded-2xl border border-zinc-200 bg-white p-3 shadow-xl shadow-zinc-900/10 dark:border-zinc-700 dark:bg-zinc-800 dark:shadow-black/40"
        style={floatingStyles}
      >
        <div className="flex items-center gap-2">
          <span className="text-zinc-400 dark:text-zinc-500">
            <LevelIcon level={level} size={14} />
          </span>
          <span className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{t("audio.volume.title")}</span>
          <span
            aria-live="polite"
            className={`ml-auto text-[13px] font-semibold tabular-nums ${
              changed ? "text-indigo-700 dark:text-indigo-300" : "text-zinc-400 dark:text-zinc-500"
            }`}
          >
            {readingText(reading)}
          </span>
          {/* Holds its place while there's nothing to reset, so the reading doesn't jump. */}
          <button
            type="button"
            onClick={() => press(0, false)}
            disabled={!changed}
            aria-label={t("audio.volume.reset")}
            title={t("audio.volume.resetTitle")}
            className={`-my-1 -mr-1 flex size-7 cursor-pointer items-center justify-center rounded-full text-zinc-400 transition-[background-color,color,scale] duration-150 ease-out hover:bg-zinc-100 hover:text-zinc-800 motion-safe:active:scale-[0.97] disabled:invisible pointer-coarse:size-9 dark:text-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-zinc-100 ${FOCUS_RING}`}
          >
            <RotateCcw size={12} aria-hidden />
          </button>
        </div>

        <div className={`relative mt-2 transition-opacity duration-150 ${level.muted ? "opacity-45" : ""}`}>
          <span
            aria-hidden
            className="pointer-events-none absolute top-0.5 h-1.5 w-px -translate-x-1/2 bg-zinc-300 dark:bg-zinc-600"
            style={{ left: `calc(7px + (100% - 14px) * ${zero / 100})` }}
          />
          <input
            ref={sliderRef}
            type="range"
            min={VOLUME_MIN_DB}
            max={VOLUME_MAX_DB}
            step={1}
            value={level.gainDb}
            aria-label={t("audio.volume.slider")}
            aria-valuetext={readingText(reading)}
            onPointerDown={gesture.begin}
            onKeyDown={(e) => STEP_KEYS.has(e.key) && gesture.begin()}
            onKeyUp={(e) => STEP_KEYS.has(e.key) && gesture.endSoon()}
            onBlur={gesture.end}
            onChange={(e) => apply(Number(e.target.value), false)}
            className="caption-range volume-range block w-full"
            style={{ "--from": `${Math.min(zero, at)}%`, "--to": `${Math.max(zero, at)}%` } as CSSProperties}
          />
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1">
          <PressButton
            pressed={muted}
            title={t("audio.volume.muteTitle")}
            onClick={() => press(level.gainDb, !muted)}
            icon={<VolumeX size={13} aria-hidden />}
            label={t("audio.volume.mute")}
          />
          <PressButton
            pressed={bleeped}
            title={t("audio.volume.bleepTitle")}
            onClick={() => {
              gesture.end();
              setWordsBleeped(wordIds, !bleeped);
            }}
            icon={<Asterisk size={13} aria-hidden />}
            label={t("audio.volume.bleep")}
          />
          <button
            type="button"
            aria-pressed={playing}
            aria-label={playing ? t("audio.stop") : t("audio.listen")}
            title={playing ? t("audio.stop") : t("audio.listen")}
            onClick={() => toggle(range.start, range.end)}
            disabled={range.end <= range.start}
            className={`ml-auto flex size-8 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,scale] duration-150 ease-out motion-safe:active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:size-10 ${FOCUS_RING} ${
              playing
                ? "bg-indigo-600 text-white hover:bg-indigo-500 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-700"
            }`}
          >
            {playing ? <Square size={10} fill="currentColor" aria-hidden /> : <Play size={11} fill="currentColor" aria-hidden className="ml-px" />}
          </button>
        </div>
        {muted && <MuteFillChoice />}
      </div>
    </FloatingPortal>
  );
}

/** Mute and Bleep: pill toggles, dark while on. */
function PressButton({
  pressed,
  title,
  onClick,
  icon,
  label,
}: {
  pressed: boolean;
  title: string;
  onClick: () => void;
  icon: ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      title={title}
      onClick={onClick}
      className={`flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-[background-color,color,scale] duration-150 ease-out motion-safe:active:scale-[0.97] pointer-coarse:h-10 ${FOCUS_RING} ${
        pressed
          ? "bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
          : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-600"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

/**
 * What a mute sounds like: room tone or silence (a project setting, so every
 * mute follows it). Offered only where there's a room to hear: otherwise one
 * line says what a mute does.
 */
function MuteFillChoice() {
  const { t } = useI18n();
  const labelId = useId();
  const fill = useEditorStore((s) => s.audioSettings.cleanup.muteFill);
  const setMuteFill = useEditorStore((s) => s.setMuteFill);
  const available = useEditorStore((s) => roomToneAvailable(selectPauseNoise(s)));
  const learnedAt = useEditorStore((s) => selectPauseNoise(s)?.sample?.start ?? null);
  if (!available) {
    return <p className="mt-2 text-[11px] leading-4 text-zinc-500 dark:text-zinc-400">{t("audio.volume.mutedHelp")}</p>;
  }
  return (
    <div className="mt-2.5 flex items-center gap-2">
      <span id={labelId} className="shrink-0 text-[11.5px] text-zinc-500 dark:text-zinc-400">
        {t("audio.fill.label")}
      </span>
      <Segmented<MuteFill>
        labelledBy={labelId}
        value={fill}
        onChange={setMuteFill}
        className="flex-1 dark:bg-zinc-900/60!"
        optionClassName="h-6 text-[11.5px]"
        options={[
          {
            value: "roomTone",
            label: t("audio.fill.roomTone"),
            title: learnedAt === null ? undefined : t("audio.fill.roomToneTitle", { time: clockTime(learnedAt) }),
          },
          { value: "silence", label: t("audio.fill.silence") },
        ]}
      />
    </div>
  );
}
