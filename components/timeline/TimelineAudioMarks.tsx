"use client";

import { Fragment, memo, useMemo } from "react";
import { VolumeX } from "lucide-react";
import { selectKeepRanges, selectLevelingPassages } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import {
  layoutLevelingTints,
  layoutVolumeMarks,
  volumeLabel,
  volumeTitle,
  type TintStep,
  type VolumeKind,
  type VolumeLabel,
  type VolumeMark,
} from "./audioMarks";
import { RULER_H, WORDBAR_H } from "./geometry";

/** Top of the waveform track. */
const TRACK_TOP = RULER_H + WORDBAR_H;
/** Volume underlines run in the word lane's bottom margin, under the chips, as words are underlined in the transcript. */
const LINE_TOP = TRACK_TOP - 4;
/** Labels hang just inside the top of the track, at the start of their change. */
const LABEL_TOP = TRACK_TOP + 4;
const LABEL_H = 15;
/** How far past the visible window marks are still drawn, so none pops in at its edges. */
const CULL_PAD_PX = 64;

/** The transcript's underlines: louder solid, quieter dashed, muted dotted. */
const LINE: Record<VolumeKind, string> = {
  louder: "border-solid border-indigo-500/80 dark:border-indigo-400/80",
  quieter: "border-dashed border-zinc-400 dark:border-zinc-500",
  muted: "border-dotted border-zinc-400 dark:border-zinc-500",
};

/** The audio panel's badges, opaque so they read over the waveform. */
const LABEL: Record<VolumeKind, string> = {
  louder:
    "bg-indigo-50 text-indigo-700 ring-indigo-200 hover:ring-indigo-300 dark:bg-indigo-950 dark:text-indigo-200 dark:ring-indigo-400/30 dark:hover:ring-indigo-400/60",
  quieter:
    "bg-white text-zinc-600 ring-zinc-200 hover:ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700 dark:hover:ring-zinc-500",
  muted:
    "bg-white text-zinc-500 ring-zinc-200 hover:ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-400 dark:ring-zinc-700 dark:hover:ring-zinc-500",
};

/** Leveling's washes, sky where it lifts and amber where it lowers, as on transcript words. */
const TINT: Record<"lift" | "lower", Record<TintStep, string>> = {
  lift: {
    1: "bg-sky-400/[0.07] dark:bg-sky-400/[0.08]",
    2: "bg-sky-400/[0.12] dark:bg-sky-400/[0.13]",
    3: "bg-sky-400/[0.18] dark:bg-sky-400/[0.2]",
  },
  lower: {
    1: "bg-amber-400/[0.08] dark:bg-amber-400/[0.07]",
    2: "bg-amber-400/[0.14] dark:bg-amber-400/[0.12]",
    3: "bg-amber-400/[0.2] dark:bg-amber-400/[0.18]",
  },
};

/**
 * The audio tools on the timeline, in original-media time like the rest of
 * it (layout in ./audioMarks.ts):
 * - volume set on selections: underlined under the word chips as in the
 *   transcript, labelled "+6 dB" or muted from the start of each change (the
 *   label stays in view while the change is), and a muted stretch's
 *   waveform faded down to a flat line (sound removed, time kept);
 * - while voice leveling is on, a sky wash where it lifts the voice and an
 *   amber one where it lowers it.
 * Only a mark's label (or, on a mark too narrow for one, a small target at
 * its top) takes the pointer: pressing it goes to the start of the change, as
 * pressing a word chip goes to its word, and hovering it says what changed.
 * Everything else lets seeking, selecting and trimming through. Rendered
 * inside the scrolling track, in its coordinates (x = time × pps).
 */
function TimelineAudioMarks({
  pps,
  scrollLeft,
  width,
}: {
  pps: number;
  scrollLeft: number;
  /** Visible width, for culling. */
  width: number;
}) {
  const { t } = useI18n();
  const regions = useEditorStore((s) => s.volumeRegions);
  const passages = useEditorStore(selectLevelingPassages);
  const keep = useEditorStore(selectKeepRanges);
  const marks = useMemo(() => layoutVolumeMarks(regions, keep, pps), [regions, keep, pps]);
  const tints = useMemo(
    () => layoutLevelingTints(passages, keep, regions, pps),
    [passages, keep, regions, pps]
  );

  if (marks.length === 0 && tints.length === 0) return null;
  const left = scrollLeft - CULL_PAD_PX;
  const right = scrollLeft + width + CULL_PAD_PX;
  const inView = (m: { x: number; width: number }) => m.x + m.width >= left && m.x <= right;
  const mutedText = t("audio.timeline.mutedLabel");

  return (
    <>
      {tints.map((tint, i) =>
        inView(tint) ? (
          <div
            key={`level-${i}`}
            aria-hidden
            className={`pointer-events-none absolute z-[1] ${TINT[tint.lift ? "lift" : "lower"][tint.step]}`}
            style={{ left: tint.x, width: tint.width, top: TRACK_TOP, bottom: 0 }}
          />
        ) : null
      )}
      {marks.map((mark) => {
        if (!inView(mark)) return null;
        const title = volumeTitle(mark);
        return (
          <VolumeMarkView
            key={mark.key}
            mark={mark}
            title={t(title.key, title.params)}
            label={volumeLabel(mark, mutedText, scrollLeft)}
          />
        );
      })}
    </>
  );
}

function VolumeMarkView({ mark, title, label }: { mark: VolumeMark; title: string; label: VolumeLabel | null }) {
  const kind = mark.pieces[0].kind;
  return (
    <>
      {mark.pieces.map((piece, i) => (
        <Fragment key={i}>
          {piece.kind === "muted" && (
            <div
              aria-hidden
              className="pointer-events-none absolute z-[2] bg-zinc-50/75 dark:bg-zinc-950/70"
              style={{ left: piece.x, width: piece.width, top: TRACK_TOP, bottom: 0 }}
            >
              <span className="absolute inset-x-0 top-1/2 h-px bg-zinc-400/80 dark:bg-zinc-500/80" />
            </div>
          )}
          <div
            aria-hidden
            className={`pointer-events-none absolute z-[2] h-0 border-t-2 ${LINE[piece.kind]}`}
            style={{ left: piece.x, width: piece.width, top: LINE_TOP }}
          />
        </Fragment>
      ))}
      <div
        role="img"
        aria-label={title}
        title={title}
        data-tl-interactive
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          useEditorStore.getState().seekTo(mark.start);
        }}
        className="absolute z-[5] cursor-pointer"
        style={
          label
            ? { left: label.x, top: LABEL_TOP, height: LABEL_H }
            : { left: mark.x - 1, width: mark.width + 2, top: LINE_TOP - 1, height: LABEL_TOP - LINE_TOP + 8 }
        }
      >
        {label && (
          <span
            className={`flex h-full items-center gap-0.5 whitespace-nowrap rounded px-1 text-[10px] font-medium leading-none tabular-nums ring-1 ring-inset transition-shadow ${LABEL[kind]}`}
          >
            {label.icon && <VolumeX size={10} aria-hidden className="shrink-0" />}
            {label.text}
          </span>
        )}
      </div>
    </>
  );
}

export default memo(TimelineAudioMarks);
