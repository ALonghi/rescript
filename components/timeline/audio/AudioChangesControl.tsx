"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { AudioLines, ChevronLeft, ChevronRight, Eye, EyeOff, MousePointerClick } from "lucide-react";
import { selectKeepRanges } from "@/lib/audio/derived";
import { formatTime } from "@/lib/edits";
import { useEditorStore } from "@/lib/store";
import { quoteRange } from "@/components/audio/audioModel";
import { useI18n } from "../../I18nProvider";
import AnchoredPopover, { INSET_FOCUS, POPOVER_FOCUS } from "./AnchoredPopover";
import AudioLegend from "./AudioLegend";
import { setChangesHidden, useAudioView } from "./audioView";
import { adjacentChange, playedChanges, type PlayedChange } from "./changes";
import { KindIcon, levelText } from "./kinds";
import LevelingControls from "./LevelingControls";

const NAV_BUTTON = `flex h-7 w-6 cursor-pointer items-center justify-center text-zinc-500 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 ${INSET_FOCUS}`;
const SECTION = "mt-3 border-t border-zinc-100 pt-2.5 dark:border-zinc-700";

/**
 * The audio tools' place in the timeline toolbar: how many volume changes
 * the edit plays, stepping to the previous or next one (wrapping round),
 * and a panel that lists them, shows or hides them on the track, says what
 * the waveform shows, and holds voice leveling's controls. Absent while
 * there are no changes and leveling is off. `reveal` scrolls the track to
 * a time.
 */
export default function AudioChangesControl({ reveal }: { reveal: (t: number) => void }) {
  const { t } = useI18n();
  const regions = useEditorStore((s) => s.volumeRegions);
  const keep = useEditorStore(selectKeepRanges);
  const leveling = useEditorStore((s) => s.audioSettings.leveling.enabled);
  const hidden = useAudioView((s) => s.hidden);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const changes = useMemo(() => playedChanges(regions, keep), [regions, keep]);
  const findButton = useCallback(() => buttonRef.current, []);

  const go = (at: number) => {
    useEditorStore.getState().seekTo(at);
    reveal(at);
  };
  const step = (dir: 1 | -1) => {
    const next = adjacentChange(changes, useEditorStore.getState().currentTime, dir);
    if (next) go(next.start);
  };

  const count = changes.length;
  if (count === 0 && !leveling) return null;
  const countLabel = count === 1 ? t("audio.timeline.countOne") : t("audio.timeline.countMany", { count });
  const name = `${t("audio.timeline.changesButton")}: ${countLabel}`;

  return (
    <div className="flex shrink-0 items-center overflow-hidden rounded-lg ring-1 ring-zinc-200 dark:ring-zinc-700">
      <button
        ref={buttonRef}
        type="button"
        data-audio-changes=""
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={hidden ? `${name}, ${t("audio.timeline.hiddenState")}` : name}
        title={hidden ? `${countLabel}, ${t("audio.timeline.hiddenState")}` : countLabel}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 cursor-pointer items-center gap-1 px-1.5 text-[11px] font-semibold tabular-nums transition-colors duration-150 ${
          open
            ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
            : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-800"
        } ${INSET_FOCUS}`}
      >
        {hidden ? <EyeOff size={13} aria-hidden /> : <AudioLines size={13} aria-hidden />}
        {count > 0 && count}
      </button>
      {count > 0 && (
        <>
          <span aria-hidden className="hidden h-4 w-px bg-zinc-200 sm:block dark:bg-zinc-700" />
          <button
            type="button"
            title={t("audio.timeline.prev")}
            aria-label={t("audio.timeline.prev")}
            onClick={() => step(-1)}
            className={`hidden sm:flex ${NAV_BUTTON}`}
          >
            <ChevronLeft size={13} aria-hidden />
          </button>
          <button
            type="button"
            title={t("audio.timeline.next")}
            aria-label={t("audio.timeline.next")}
            onClick={() => step(1)}
            className={`hidden sm:flex ${NAV_BUTTON}`}
          >
            <ChevronRight size={13} aria-hidden />
          </button>
        </>
      )}
      {open && (
        <AnchoredPopover
          label={t("audio.timeline.changesButton")}
          findAnchor={findButton}
          opener={null}
          onClose={() => setOpen(false)}
          placement="top-start"
          focusSelector="[data-change-row]"
          className="w-80"
        >
          <div className="flex items-center gap-2">
            <span className="min-w-0 truncate text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">
              {t("audio.timeline.changesButton")}
            </span>
            <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 text-[10px] font-medium tabular-nums text-zinc-500 dark:bg-zinc-700 dark:text-zinc-300">
              {count}
            </span>
            <button
              type="button"
              title={hidden ? t("audio.timeline.showTitle") : t("audio.timeline.hideTitle")}
              onClick={() => setChangesHidden(!hidden)}
              className={`ml-auto flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-medium text-zinc-600 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-700 dark:hover:text-zinc-50 ${POPOVER_FOCUS}`}
            >
              {hidden ? <Eye size={13} aria-hidden /> : <EyeOff size={13} aria-hidden />}
              {hidden ? t("audio.timeline.show") : t("audio.timeline.hide")}
            </button>
          </div>
          {count > 0 ? (
            <ChangeList
              changes={changes}
              onPick={(at) => {
                go(at);
                setOpen(false);
                buttonRef.current?.focus({ preventScroll: true });
              }}
            />
          ) : (
            <p className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">
              <MousePointerClick size={13} aria-hidden className="mt-px shrink-0" />
              {t("audio.timeline.none")}
            </p>
          )}
          <div className={SECTION}>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
              {t("audio.timeline.legend")}
            </p>
            <AudioLegend />
          </div>
          <div className={SECTION}>
            <LevelingControls />
          </div>
        </AnchoredPopover>
      )}
    </div>
  );
}

/** The changes, each going to where it starts to play. */
function ChangeList({ changes, onPick }: { changes: PlayedChange[]; onPick: (at: number) => void }) {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const keep = useEditorStore(selectKeepRanges);
  return (
    <ul className="-mx-1.5 mt-1.5 max-h-48 space-y-0.5 overflow-y-auto overscroll-contain">
      {changes.map(({ region, kind, start }) => (
        <li key={region.id}>
          <button
            type="button"
            data-change-row=""
            onClick={() => onPick(start)}
            className={`flex w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors duration-150 hover:bg-zinc-100 dark:hover:bg-zinc-700/70 ${INSET_FOCUS}`}
          >
            <span className="flex w-[4.5rem] shrink-0 items-center gap-1 text-[12px] font-semibold tabular-nums text-zinc-800 dark:text-zinc-100">
              <KindIcon kind={kind} bleep={region.bleep} size={12} />
              {levelText(region, t)}
            </span>
            <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-500 dark:text-zinc-400">
              {quoteRange(words, keep, region.start, region.end) ?? "…"}
            </span>
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-zinc-400">{formatTime(start)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
