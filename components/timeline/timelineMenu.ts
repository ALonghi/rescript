/**
 * The timeline's context menu as decisions: which entries apply to what was
 * right-clicked (timelineTarget in ./targets.ts), what each one does, the
 * shortcut it shows, and what it would change for the timeline to preview
 * while it's hovered. Only entries that apply are listed; there are no
 * disabled ones. `runTimelineCommand` carries a choice out through the
 * store's actions. Plain data and functions, tested without React.
 */
import {
  clampVolumeDb,
  selectionSpans,
  volumeOfSpans,
  VOLUME_MAX_DB,
  VOLUME_MIN_DB,
  type VolumeChange,
  type VolumeRegion,
} from "@/lib/audio/regions";
import { canSplitAt, MIN_CLIP_DURATION } from "@/lib/edits";
import { DEFAULT_PAUSE_S, PAUSE_PRESETS, pausePointNear, type PlacedInsertion } from "@/lib/insertions";
import type { ClipSegment, SceneBoundary, TimeRange, Word } from "@/lib/types";
import type { TimelineTarget } from "./targets";

export type TimelineCommand =
  | { type: "split"; at: number }
  | { type: "add-pause"; at: number; seconds: number }
  | { type: "pause-length"; id: number; seconds: number }
  | { type: "delete-pause"; id: number }
  | { type: "trim"; edge: "in" | "out"; from: number; to: number }
  | { type: "delete-clip"; index: number }
  | { type: "restore-cut"; index: number }
  | { type: "join"; id: number }
  | { type: "delete-word"; id: number }
  | { type: "restore-word"; id: number }
  | { type: "range-volume"; range: TimeRange; change: VolumeChange }
  | { type: "word-volume"; id: number; change: VolumeChange };

export type MenuItemId =
  | "split"
  | "add-pause"
  | "pause-length"
  | "delete-pause"
  | "trim-start"
  | "trim-end"
  | "mute"
  | "bleep"
  | "delete-clip"
  | "restore"
  | "join"
  | "delete-word"
  | "restore-word";

/** What an entry would change, drawn on the timeline while it's hovered. */
export type MenuPreview =
  | { kind: "cut"; ranges: TimeRange[] }
  | { kind: "restore"; ranges: TimeRange[] }
  | { kind: "remove-pause"; id: number }
  | { kind: "join"; id: number };

export type MenuEntry =
  | {
      kind: "item";
      id: MenuItemId;
      command: TimelineCommand;
      shortcut?: string;
      destructive?: boolean;
      /** A toggle that's on. */
      checked?: boolean;
      preview?: MenuPreview;
    }
  /** A row of pause lengths: adding one, or setting a pause's (`current` marks its own). */
  | {
      kind: "lengths";
      id: "add-pause" | "pause-length";
      shortcut?: string;
      options: Array<{ seconds: number; command: TimelineCommand; current: boolean }>;
    }
  /** A volume stepper over a clip or word. */
  | {
      kind: "volume";
      level: VolumeChange & { mixed: boolean };
      down: TimelineCommand | null;
      up: TimelineCommand | null;
    }
  | { kind: "separator" };

/** Everything the menu decides from. */
export interface MenuState {
  target: TimelineTarget;
  words: readonly Word[];
  clips: readonly ClipSegment[];
  /** Cut ranges (`getCutRanges`), as `TimelineTarget` indexes them. */
  cuts: readonly TimeRange[];
  sceneBoundaries: readonly SceneBoundary[];
  pauses: readonly PlacedInsertion[];
  regions: readonly VolumeRegion[];
  duration: number;
  /** The playhead's media time; null while it's inside a pause. */
  playhead: number | null;
}

/** Shortcut glyphs, as the menu shows them. */
export const SHORTCUTS = { split: "S", pause: "P", trimStart: "Q", trimEnd: "W", delete: "⌫" } as const;

/** A volume stepper's step, dB (as on a change's own popover). */
const VOLUME_STEP_DB = 1;

const MUTE: VolumeChange = { gainDb: 0, muted: true };
const BLEEP: VolumeChange = { gainDb: 0, muted: true, bleep: true };
const UNMUTE: VolumeChange = { gainDb: 0, muted: false };

function lengths(at: number): MenuEntry {
  return {
    kind: "lengths",
    id: "add-pause",
    shortcut: SHORTCUTS.pause,
    options: PAUSE_PRESETS.map((seconds) => ({ seconds, current: false, command: { type: "add-pause", at, seconds } })),
  };
}

/** Volume stepper, Mute and Bleep for a level, with `apply` making each change's command. */
function soundEntries(
  level: VolumeChange & { mixed: boolean },
  apply: (change: VolumeChange) => TimelineCommand
): MenuEntry[] {
  const db = level.muted || level.mixed ? 0 : level.gainDb;
  const step = (dir: -1 | 1) => {
    const next = clampVolumeDb(db + dir * VOLUME_STEP_DB);
    return next === db && !level.muted ? null : apply({ gainDb: level.muted ? db : next, muted: false });
  };
  const muted = level.muted && !level.mixed && !level.bleep;
  const bleeped = level.muted && !level.mixed && !!level.bleep;
  return [
    {
      kind: "volume",
      level,
      down: db <= VOLUME_MIN_DB && !level.muted ? null : step(-1),
      up: db >= VOLUME_MAX_DB && !level.muted ? null : step(1),
    },
    { kind: "item", id: "mute", checked: muted, command: apply(muted ? UNMUTE : MUTE) },
    { kind: "item", id: "bleep", checked: bleeped, command: apply(bleeped ? UNMUTE : BLEEP) },
  ];
}

/** Drop separators that would sit at either end or next to another. */
function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const e of entries) {
    if (e.kind === "separator" && (out.length === 0 || out[out.length - 1].kind === "separator")) continue;
    out.push(e);
  }
  while (out.length > 0 && out[out.length - 1].kind === "separator") out.pop();
  return out;
}

/** The entries for `state.target`, in order; empty when nothing applies. */
export function timelineMenu(state: MenuState): MenuEntry[] {
  const { target, words, clips, cuts, sceneBoundaries, pauses, regions, duration, playhead } = state;
  const sep: MenuEntry = { kind: "separator" };
  const splitAt = (t: number): MenuEntry[] =>
    canSplitAt(t, duration, cuts as TimeRange[], sceneBoundaries as SceneBoundary[])
      ? [{ kind: "item", id: "split", shortcut: SHORTCUTS.split, command: { type: "split", at: t } }]
      : [];

  switch (target.kind) {
    case "pause": {
      const pause = pauses.find((p) => p.id === target.id);
      if (!pause) return [];
      const split = sceneBoundaries.find((b) => Math.abs(b.time - pause.point) < 1e-6);
      return tidy([
        {
          kind: "lengths",
          id: "pause-length",
          options: PAUSE_PRESETS.map((seconds) => ({
            seconds,
            current: Math.abs(pause.duration - seconds) < 1e-6,
            command: { type: "pause-length", id: pause.id, seconds },
          })),
        },
        ...(split
          ? [sep, { kind: "item" as const, id: "join" as const, command: { type: "join" as const, id: split.id }, preview: { kind: "join" as const, id: split.id } }]
          : []),
        sep,
        {
          kind: "item",
          id: "delete-pause",
          shortcut: SHORTCUTS.delete,
          destructive: true,
          command: { type: "delete-pause", id: pause.id },
          preview: { kind: "remove-pause", id: pause.id },
        },
      ]);
    }
    case "split":
      return tidy([
        lengths(target.time),
        sep,
        { kind: "item", id: "join", command: { type: "join", id: target.id }, preview: { kind: "join", id: target.id } },
      ]);
    case "cut": {
      const cut = cuts[target.index];
      if (!cut) return [];
      return [
        {
          kind: "item",
          id: "restore",
          shortcut: SHORTCUTS.delete,
          command: { type: "restore-cut", index: target.index },
          preview: { kind: "restore", ranges: [{ start: cut.start, end: cut.end }] },
        },
      ];
    }
    case "word": {
      const word = words.find((w) => w.id === target.wordId);
      if (!word) return [];
      const inCut = word.deleted || cuts.some((c) => word.start >= c.start - 1e-4 && word.end <= c.end + 1e-4);
      if (inCut) {
        return [
          {
            kind: "item",
            id: "restore-word",
            shortcut: SHORTCUTS.delete,
            command: { type: "restore-word", id: word.id },
            preview: { kind: "restore", ranges: [{ start: word.start, end: word.end }] },
          },
        ];
      }
      // Between words, on the side of the word nearer the pointer.
      const edge = target.time - word.start < word.end - target.time ? word.start : word.end;
      const level = volumeOfSpans(regions, selectionSpans(words, [word.id], duration));
      return tidy([
        ...splitAt(edge),
        lengths(edge),
        sep,
        ...soundEntries(level, (change) => ({ type: "word-volume", id: word.id, change })),
        sep,
        {
          kind: "item",
          id: "delete-word",
          shortcut: SHORTCUTS.delete,
          destructive: true,
          command: { type: "delete-word", id: word.id },
          preview: { kind: "cut", ranges: [{ start: word.start, end: word.end }] },
        },
      ]);
    }
    case "clip": {
      const clip = clips.find((c) => c.index === target.index);
      if (!clip) return [];
      const range = { start: clip.start, end: clip.end };
      const inside =
        playhead !== null && playhead > clip.start + MIN_CLIP_DURATION && playhead < clip.end - MIN_CLIP_DURATION;
      const trims: MenuEntry[] = inside
        ? [
            {
              kind: "item",
              id: "trim-start",
              shortcut: SHORTCUTS.trimStart,
              destructive: true,
              command: { type: "trim", edge: "in", from: clip.start, to: playhead },
              preview: { kind: "cut", ranges: [{ start: clip.start, end: playhead }] },
            },
            {
              kind: "item",
              id: "trim-end",
              shortcut: SHORTCUTS.trimEnd,
              destructive: true,
              command: { type: "trim", edge: "out", from: clip.end, to: playhead },
              preview: { kind: "cut", ranges: [{ start: playhead, end: clip.end }] },
            },
          ]
        : [];
      const at = pausePointNear(target.time, words);
      return tidy([
        ...splitAt(at),
        lengths(at),
        sep,
        ...trims,
        sep,
        ...soundEntries(volumeOfSpans(regions, [range]), (change) => ({ type: "range-volume", range, change })),
        sep,
        {
          kind: "item",
          id: "delete-clip",
          shortcut: SHORTCUTS.delete,
          destructive: true,
          command: { type: "delete-clip", index: clip.index },
          preview: { kind: "cut", ranges: [range] },
        },
      ]);
    }
    case "copy":
    case "empty":
      return [];
  }
}

/** The store actions commands go through (a subset of `EditorState`). */
export interface TimelineActions {
  splitAt: (t: number) => boolean;
  addPause: (at: number, seconds?: number) => number | null;
  setPauseDuration: (id: number, seconds: number) => void;
  removeInsertion: (id: number) => void;
  trimEdge: (edge: "in" | "out", from: number, to: number) => void;
  setSelectedClipIndex: (index: number | null) => void;
  deleteSelectedClip: () => boolean;
  setSelectedCutIndex: (index: number | null) => void;
  restoreSelectedCut: () => boolean;
  removeSceneBoundary: (id: number) => void;
  deleteWords: (ids: number[]) => void;
  restoreWords: (ids: number[]) => void;
  setSelectedWords: (ids: number[]) => void;
  setRangeVolume: (range: TimeRange, change: VolumeChange) => void;
  setWordsVolume: (ids: number[], change: VolumeChange) => void;
}

/** Carry out a menu choice. */
export function runTimelineCommand(command: TimelineCommand, actions: TimelineActions): void {
  switch (command.type) {
    case "split":
      actions.splitAt(command.at);
      return;
    case "add-pause":
      actions.addPause(command.at, command.seconds);
      return;
    case "pause-length":
      actions.setPauseDuration(command.id, command.seconds);
      return;
    case "delete-pause":
      actions.removeInsertion(command.id);
      return;
    case "trim":
      actions.trimEdge(command.edge, command.from, command.to);
      return;
    case "delete-clip":
      actions.setSelectedClipIndex(command.index);
      actions.deleteSelectedClip();
      return;
    case "restore-cut":
      actions.setSelectedCutIndex(command.index);
      actions.restoreSelectedCut();
      return;
    case "join":
      actions.removeSceneBoundary(command.id);
      return;
    case "delete-word":
      actions.deleteWords([command.id]);
      actions.setSelectedWords([]);
      return;
    case "restore-word":
      actions.restoreWords([command.id]);
      actions.setSelectedWords([]);
      return;
    case "range-volume":
      actions.setRangeVolume(command.range, command.change);
      return;
    case "word-volume":
      actions.setWordsVolume([command.id], command.change);
      return;
  }
}

/** What the playhead shortcuts read. */
export interface PlayheadState {
  words: readonly Word[];
  clips: readonly ClipSegment[];
  pauses: readonly PlacedInsertion[];
  currentTime: number;
  /** The pause the playhead is in, if any. */
  insertPlayhead: { id: number } | null;
}

/**
 * The edit a playhead shortcut makes: P adds a pause at the playhead (between
 * words; inside a pause, it lengthens that one), Q and W trim the clip under
 * the playhead's start or end to it. Null when it has nothing to act on.
 */
export function playheadCommand(key: "p" | "q" | "w", s: PlayheadState): TimelineCommand | null {
  if (key === "p") {
    const inside = s.insertPlayhead ? s.pauses.find((p) => p.id === s.insertPlayhead!.id) : undefined;
    const at = inside ? inside.at : pausePointNear(s.currentTime, s.words);
    return { type: "add-pause", at, seconds: DEFAULT_PAUSE_S };
  }
  if (s.insertPlayhead) return null;
  const t = s.currentTime;
  const clip = s.clips.find((c) => t > c.start + MIN_CLIP_DURATION && t < c.end - MIN_CLIP_DURATION);
  if (!clip) return null;
  return key === "q"
    ? { type: "trim", edge: "in", from: clip.start, to: t }
    : { type: "trim", edge: "out", from: clip.end, to: t };
}
