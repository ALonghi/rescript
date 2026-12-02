import type { RetakeWordMark } from "./reviewModel";

/**
 * Rounded ends for a highlighted run. The start reaches 3px further left
 * (padding pulled back by an equal negative margin, so no text moves) to
 * balance the trailing space the run's last word already covers.
 */
const EDGE = {
  start: "-ml-[3px] rounded-l-[4px] pl-[3px]",
  end: "rounded-r-[4px]",
  both: "-ml-[3px] rounded-[4px] pl-[3px]",
} as const;

/** Cut words: a quiet rose wash, struck through on the focused suggestion. */
const CUT = {
  idle: "bg-rose-50 hover:bg-rose-100/80 dark:bg-rose-400/10 dark:hover:bg-rose-400/20",
  idlePlaying: "bg-rose-100 dark:bg-rose-400/20",
  active:
    "bg-rose-200/70 text-rose-950 line-through decoration-rose-500/80 dark:bg-rose-400/30 dark:text-rose-50 dark:decoration-rose-300/80",
  activePlaying:
    "bg-rose-300/70 text-rose-950 line-through decoration-rose-600/80 dark:bg-rose-400/45 dark:text-rose-50 dark:decoration-rose-200/80",
} as const;

/** The focused suggestion's kept take. Also used by the review panel's preview. */
export const RETAKE_KEEP_UNDERLINE =
  "underline decoration-emerald-500/70 decoration-2 underline-offset-[5px] dark:decoration-emerald-400/70";
const KEEP_TEXT = "text-zinc-900 dark:text-zinc-50";
/** Matches the transcript's own playhead word. */
const PLAYHEAD = "bg-neutral-200/80 dark:bg-neutral-700/80";

/**
 * Classes for a transcript word the review marks: cut words get a rose wash,
 * struck through on the focused suggestion to preview the cut, and the
 * focused suggestion's kept take is underlined in emerald. `playing` (the
 * playhead word) is a step stronger, so an audition can be followed word by
 * word. The last kept word carries its underline on the text instead (see
 * {@link underlinesOwnText}), so it stops at the word, not the space after it.
 */
export function retakeWordClass(mark: RetakeWordMark, playing: boolean): string {
  const edge = mark.edge ? EDGE[mark.edge] : "";
  if (mark.role === "cut") {
    const tone = mark.active
      ? playing
        ? CUT.activePlaying
        : CUT.active
      : playing
        ? CUT.idlePlaying
        : CUT.idle;
    return `${tone} ${edge}`;
  }
  const underline = underlinesOwnText(mark) ? "" : RETAKE_KEEP_UNDERLINE;
  return `${KEEP_TEXT} ${underline} ${playing ? PLAYHEAD : ""} ${edge}`;
}

/** Whether the word's text, not its whole span, carries the kept-take underline. */
export function underlinesOwnText(mark: RetakeWordMark | undefined): boolean {
  return mark?.role === "keep" && (mark.edge === "end" || mark.edge === "both");
}
