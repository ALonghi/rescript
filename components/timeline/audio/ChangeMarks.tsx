"use client";

import { memo, useMemo } from "react";
import { Layers } from "lucide-react";
import { selectKeepRanges } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../../I18nProvider";
import { layoutChangeMarks, markLabel, volumeKind, volumeTitle, type VolumeMark } from "../audioMarks";
import { RULER_H, WORDBAR_H, type TrackScale } from "../geometry";
import { POPOVER_FOCUS } from "./AnchoredPopover";
import { toggleChange, useAudioView } from "./audioView";
import ChangePopover from "./ChangePopover";
import { groupTarget, holdsTarget, volumeTarget } from "./changes";
import { KindIcon } from "./kinds";

const TRACK_TOP = RULER_H + WORDBAR_H;
/** The bracket over a change runs along the top of the track. */
const BRACKET_TOP = TRACK_TOP + 3;
const BRACKET_H = 5;
const PILL_TOP = TRACK_TOP + 10;
const PILL_H = 18;
/** Narrowest press target for a change with no room for a label. */
const MIN_TARGET_PX = 14;
/** How far past the visible window marks are still drawn, so none pops in at its edges. */
const CULL_PAD_PX = 64;

const PILL_STYLE = {
  louder: "bg-white text-indigo-700 dark:bg-zinc-900 dark:text-indigo-200",
  quieter: "bg-white text-zinc-700 dark:bg-zinc-900 dark:text-zinc-200",
  muted: "bg-white text-zinc-700 dark:bg-zinc-900 dark:text-zinc-200",
  group: "bg-zinc-800 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white",
} as const;

/** A label's ring, unless its popover is open (then ANCHORED_RING, in its place: two ring colours would fight). */
const PILL_RING = {
  louder: "ring-1 ring-indigo-300 hover:ring-indigo-500 dark:ring-indigo-400/50 dark:hover:ring-indigo-300",
  quieter: "ring-1 ring-zinc-300 hover:ring-zinc-500 dark:ring-zinc-600 dark:hover:ring-zinc-400",
  muted: "ring-1 ring-zinc-300 hover:ring-zinc-500 dark:ring-zinc-600 dark:hover:ring-zinc-400",
  group: "ring-1 ring-zinc-800 dark:ring-zinc-100",
} as const;
const ANCHORED_RING = "ring-2 ring-indigo-500 dark:ring-indigo-400";

const BRACKET_STYLE = {
  louder: "border-indigo-500/90 dark:border-indigo-300/90",
  quieter: "border-zinc-400 dark:border-zinc-500",
  muted: "border-zinc-400 dark:border-zinc-500",
  group: "border-zinc-500 dark:border-zinc-400",
} as const;

/**
 * The volume changes over the track, in its coordinates (`scale`: pauses take room).
 * The canvas draws the waveform as you'll hear it (../heardWaveform.ts);
 * over it, each change gets a bracket along the top of the track and a
 * label at its start that opens its actions (./ChangePopover.tsx). Changes
 * too close to tell apart share one mark, which lists them. Only labels and
 * brackets take the pointer; everything else lets seeking, selecting and
 * trimming through. Nothing shows while the changes are hidden.
 */
function ChangeMarks({ scale, scrollLeft, width }: { scale: TrackScale; scrollLeft: number; width: number }) {
  const { t } = useI18n();
  const regions = useEditorStore((s) => s.volumeRegions);
  const keep = useEditorStore(selectKeepRanges);
  const open = useAudioView((s) => s.target);
  const hidden = useAudioView((s) => s.hidden);
  const marks = useMemo(() => layoutChangeMarks(regions, keep, scale.pps, scale.x), [regions, keep, scale]);
  if (hidden) return null;

  const left = scrollLeft - CULL_PAD_PX;
  const right = scrollLeft + width + CULL_PAD_PX;
  const mutedText = t("audio.timeline.mutedLabel");
  const bleepedText = t("audio.bleeped");

  return (
    <>
      {marks.map((mark, i) => {
        const anchored = holdsTarget(open, keep, scale.at(mark.x).t, scale.at(mark.x + mark.width).t);
        if (!anchored && (mark.x + mark.width < left || mark.x > right)) return null;
        const title = volumeTitle(mark);
        return (
          <ChangeMark
            key={mark.key}
            mark={mark}
            nextX={marks[i + 1]?.x ?? Infinity}
            viewLeft={scrollLeft}
            title={t(title.key, title.params)}
            mutedText={mark.level?.bleep ? bleepedText : mutedText}
            anchored={anchored}
          />
        );
      })}
      <ChangePopover />
    </>
  );
}

/** Open a mark's change, or the list of those it gathers. */
function pressMark(mark: VolumeMark, el: HTMLElement) {
  const regions = useEditorStore.getState().volumeRegions.filter((r) => mark.ids.includes(r.id));
  if (regions.length === 0) return;
  toggleChange(mark.count > 1 ? groupTarget(regions) : volumeTarget(regions[0]), el);
}

function ChangeMark({
  mark,
  nextX,
  viewLeft,
  title,
  mutedText,
  anchored,
}: {
  mark: VolumeMark;
  /** Where the next mark starts: a label may run on until just before it. */
  nextX: number;
  viewLeft: number;
  title: string;
  mutedText: string;
  /** The popover hangs from this mark. */
  anchored: boolean;
}) {
  const kind = mark.level ? volumeKind(mark.level) : null;
  const style = kind ?? "group";
  const label = markLabel(mark, nextX, mutedText, viewLeft);
  const icon = kind ? <KindIcon kind={kind} bleep={mark.level?.bleep} size={11} /> : <Layers size={11} aria-hidden />;
  const targetW = Math.max(MIN_TARGET_PX, mark.width);
  return (
    <>
      {mark.pieces.map((piece, i) => (
        <div
          key={i}
          aria-hidden
          className={`pointer-events-none absolute z-[2] rounded-t-[2px] border-x-[1.5px] border-t-[1.5px] ${BRACKET_STYLE[style]}`}
          style={{ left: piece.x, width: Math.max(2, piece.width), top: BRACKET_TOP, height: BRACKET_H }}
        />
      ))}
      {/* The bracket takes a press too. With a label to tab to, it stays out of the tab order. */}
      <button
        type="button"
        data-tl-interactive
        data-audio-open={anchored && !label ? "" : undefined}
        aria-hidden={label ? true : undefined}
        aria-label={title}
        title={title}
        tabIndex={label ? -1 : 0}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => pressMark(mark, e.currentTarget)}
        className={`absolute z-[5] cursor-pointer rounded-sm ${POPOVER_FOCUS}`}
        style={{
          left: mark.x + mark.width / 2 - targetW / 2,
          width: targetW,
          top: BRACKET_TOP - 3,
          height: BRACKET_H + 6,
        }}
      />
      {label && (
        <button
          type="button"
          data-tl-interactive
          data-audio-open={anchored ? "" : undefined}
          aria-label={title}
          title={title}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => pressMark(mark, e.currentTarget)}
          className={`absolute z-[5] flex cursor-pointer items-center gap-[3px] whitespace-nowrap rounded-full px-1.5 text-[11px] font-semibold leading-none tabular-nums shadow-sm shadow-zinc-900/5 transition-[box-shadow,background-color] duration-150 ${PILL_STYLE[style]} ${
            anchored ? ANCHORED_RING : PILL_RING[style]
          } ${POPOVER_FOCUS}`}
          style={{ left: label.x, top: PILL_TOP, height: PILL_H }}
        >
          {icon}
          {label.text}
        </button>
      )}
    </>
  );
}

export default memo(ChangeMarks);
