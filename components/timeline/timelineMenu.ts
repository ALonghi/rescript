/**
 * The timeline's context menu as decisions: which entries apply to what was
 * right-clicked (timelineTarget in ./targets.ts), what each one does (a
 * command, ./timelineCommands.ts), the shortcut it shows, and what it would
 * change for the timeline to preview while it's hovered. Only entries that
 * apply are listed; there are no disabled ones. An entry shows a key only
 * when pressing it would do the same: the target is selected when its menu
 * opens, so the selection's keys always match; the playhead's keys (S, P,
 * M, and ⇧/ with nothing selected) only when the entry acts at the
 * playhead. Plain data and functions, tested without React.
 */
import {
  clampVolumeDb,
  volumeOfSpans,
  VOLUME_MAX_DB,
  VOLUME_MIN_DB,
  type VolumeChange,
  type VolumeRegion,
} from "@/lib/audio/regions";
import type { EditClock, TrackClock } from "@/lib/clocks";
import { canSplitAt, MIN_CLIP_DURATION, restoreRangesResult } from "@/lib/edits";
import { isCopy, PAUSE_PRESETS, PAUSE_STEP_S, pausePointNear, type PlacedInsertion } from "@/lib/insertions";
import { canSplitInsertion } from "@/lib/insertionSplit";
import { markerAnchorAt, markerEdited } from "@/lib/markers";
import { aroundSpanWindow, aroundWindow, rangeWindow } from "@/lib/sequencePlayback";
import { SPEED_PRESETS } from "@/lib/speed";
import {
  anchorEdited,
  baseRange,
  insertionRange,
  rangeParts,
  rangeSoundSpans,
  rangeTrack,
  type RangeParts,
  type TrackRange,
} from "@/lib/trackRange";
import type { ClipSegment, ManualCut, Marker, SceneBoundary, TimeRange, Word } from "@/lib/types";
import { clipShortcutGlyphs } from "../menuShortcuts";
import type { TimelineTarget } from "./targets";
import { playheadCommand, soundTarget, soundToggle, type SoundTarget, type TimelineCommand } from "./timelineCommands";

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
  | "join-copies"
  | "join-pauses"
  | "delete-word"
  | "restore-word"
  | "play-range"
  | "play-around"
  | "add-marker"
  | "duplicate"
  | "move-to-start"
  | "copy-to-start"
  | "delete-range"
  | "rename-marker"
  | "delete-marker";

/** What an entry would change, drawn on the timeline while it's hovered. */
export type MenuPreview =
  | { kind: "cut"; ranges: TimeRange[] }
  | { kind: "restore"; ranges: TimeRange[] }
  | { kind: "remove-pause"; id: number }
  | { kind: "join"; id: number }
  /** A split pause's or copy's halves, about to be one again. */
  | { kind: "join-insertions"; first: number; second: number };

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
  /** A volume stepper over a clip, word or range. */
  | {
      kind: "volume";
      level: VolumeChange & { mixed: boolean };
      down: TimelineCommand | null;
      up: TimelineCommand | null;
    }
  /**
   * Speeds for a range: the presets, and any typed by hand (a `speed`
   * command on `range`). `current` is the speed it plays at, null when mixed.
   */
  | {
      kind: "speed";
      range: TrackRange;
      current: number | null;
      options: Array<{ rate: number; command: TimelineCommand; current: boolean }>;
    }
  | { kind: "separator" };

/** Everything the menu decides from. */
export interface MenuState {
  target: TimelineTarget;
  words: readonly Word[];
  clips: readonly ClipSegment[];
  /** Cut ranges (`getCutRanges`), as `TimelineTarget` indexes them. */
  cuts: readonly TimeRange[];
  /** The manual cuts: with the words, what Restore can bring back (`restoreRangesResult`). */
  manualCuts: readonly ManualCut[];
  sceneBoundaries: readonly SceneBoundary[];
  /** Every pause and copy, as placed (lib/insertions.ts). */
  pauses: readonly PlacedInsertion[];
  regions: readonly VolumeRegion[];
  duration: number;
  /** The playhead's media time; null while it's inside a pause or copy. */
  playhead: number | null;
  /** The pause or copy the playhead is in, and how far in; null on the recording. */
  insertPlayhead: { id: number; offset: number } | null;
  /** The selected range: what a `range` target is. */
  range: TrackRange | null;
  markers: readonly Marker[];
  /** The timeline's axis and the edit's clock (lib/clocks.ts). */
  clock: TrackClock;
  edit: EditClock;
  /** Seconds the edit plays. */
  editedLength: number;
  /** The retake review is open: D and P are its keys (components/editorKeys.ts), so no entry shows them. Absent: closed. */
  review?: boolean;
}

/**
 * Shortcut glyphs, as the menu shows them: the key that does each in the
 * editor (components/menuShortcuts.ts reads them off its key table, so the
 * two can't disagree), none for the retake review's D and P while it's open
 * (Duplicate is ⇧D then), and Return, which names a marker.
 */
function menuKeys(review: boolean) {
  const keys = clipShortcutGlyphs(review);
  return {
    split: keys.split,
    pause: keys["add-pause"],
    trimStart: keys["trim-start"],
    trimEnd: keys["trim-end"],
    delete: keys.delete,
    duplicate: keys.duplicate,
    marker: keys["add-marker"],
    playRange: keys["play-range"],
    playAround: keys["play-around"],
    rename: "↵",
    mute: keys.mute,
    bleep: keys.bleep,
  };
}
type MenuKeys = ReturnType<typeof menuKeys>;
const KEYS = { closed: menuKeys(false), review: menuKeys(true) };
/** The glyphs with the retake review closed. */
export const SHORTCUTS: MenuKeys = KEYS.closed;
/** The glyphs for `state`, the review open or not. */
const keysOf = (state: Pick<MenuState, "review">): MenuKeys => (state.review ? KEYS.review : KEYS.closed);

/** A volume stepper's step, dB (as on a change's own popover). */
const VOLUME_STEP_DB = 1;
/** The speeds a range menu offers, normal speed among them. */
export const MENU_SPEEDS: readonly number[] = [...SPEED_PRESETS.slice(0, 2), 1, ...SPEED_PRESETS.slice(2)];

const EPS = 1e-6;
/** Seconds within which a point counts as the playhead's. */
const PLAYHEAD_EPS = 1e-4;
const SEP: MenuEntry = { kind: "separator" };

function lengths(make: (seconds: number) => TimelineCommand, shortcut?: string): MenuEntry {
  return {
    kind: "lengths",
    id: "add-pause",
    ...(shortcut ? { shortcut } : {}),
    options: PAUSE_PRESETS.map((seconds) => ({ seconds, current: false, command: make(seconds) })),
  };
}

/**
 * Volume stepper, Mute and Bleep for a sound (`soundTarget`, which ⇧M and ⇧B
 * change too, and toggle the same way: `soundToggle`), at its level in
 * `regions`.
 */
function soundEntries(regions: readonly VolumeRegion[], sound: SoundTarget, keys: MenuKeys): MenuEntry[] {
  const level = volumeOfSpans(regions, sound.spans);
  const db = level.muted || level.mixed ? 0 : level.gainDb;
  const step = (dir: -1 | 1) => {
    const next = clampVolumeDb(db + dir * VOLUME_STEP_DB);
    return next === db && !level.muted ? null : sound.set({ gainDb: level.muted ? db : next, muted: false });
  };
  const mute = soundToggle(level, false);
  const bleep = soundToggle(level, true);
  return [
    {
      kind: "volume",
      level,
      down: db <= VOLUME_MIN_DB && !level.muted ? null : step(-1),
      up: db >= VOLUME_MAX_DB && !level.muted ? null : step(1),
    },
    { kind: "item", id: "mute", ...keyIf(true, keys.mute), checked: mute.on, command: sound.set(mute.change) },
    { kind: "item", id: "bleep", ...keyIf(true, keys.bleep), checked: bleep.on, command: sound.set(bleep.change) },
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

/** `key` when pressing it does what the entry does, else nothing to show (nor with no key for it). */
const keyIf = (same: boolean, key: string | undefined): { shortcut?: string } => (same && key ? { shortcut: key } : {});

/** Whether original time `t` is where the playhead is (on the recording's track; never while it's in a pause or copy). */
function atPlayhead(state: MenuState, t: number): boolean {
  return state.playhead !== null && Math.abs(t - state.playhead) < PLAYHEAD_EPS;
}

/** Where P would add its pause (`playheadCommand`), or null while the playhead is in a pause or copy. */
function pausePointOfP(state: MenuState): number | null {
  if (state.playhead === null) return null;
  const p = playheadCommand("p", { ...state, currentTime: state.playhead, insertPlayhead: null });
  return p?.type === "add-pause" ? p.at : null;
}

/** Whether the playhead is `offset` seconds into pause or copy `id`. */
function playheadIn(state: MenuState, id: number, offset: number): boolean {
  const head = state.insertPlayhead;
  return head !== null && head.id === id && Math.abs(head.offset - offset) < PLAYHEAD_EPS;
}

/**
 * Split Here in a pause or a copy pressed `offset` seconds in. At the
 * playhead when that's where (a menu opened from the keyboard): S, which
 * splits there, shows. Else, as on the recording, out of a word to its
 * nearer edge for a copy, and on the pause grid for a pause (where either
 * still leaves both halves long enough). None where it can't be split.
 */
function splitInsertionEntry(state: MenuState, i: PlacedInsertion, offset: number): MenuEntry[] {
  const keyed = playheadIn(state, i.id, offset);
  const snap = isCopy(i)
    ? (pausePointNear(i.fill.start + offset * i.fill.rate, state.words) - i.fill.start) / i.fill.rate
    : Number((Math.round(offset / PAUSE_STEP_S) * PAUSE_STEP_S).toFixed(3));
  const at = keyed ? state.insertPlayhead!.offset : canSplitInsertion(i, snap) ? snap : offset;
  if (!canSplitInsertion(i, at)) return [];
  return [{ kind: "item", id: "split", ...keyIf(keyed, keysOf(state).split), command: { type: "split-insertion", id: i.id, offset: at } }];
}

/**
 * Play Around `start`–`end` (or around `start`). ⇧/ plays around what's
 * selected, which the menu's target is, else the playhead: `atPlayhead`
 * says whether a point the menu plays around is that.
 */
const playAround = (state: MenuState, start: number, end = start, keyed = true): MenuEntry => ({
  kind: "item",
  id: "play-around",
  ...keyIf(keyed, keysOf(state).playAround),
  command: {
    type: "play",
    window: end > start ? aroundSpanWindow(start, end, state.editedLength) : aroundWindow(start, state.editedLength),
  },
});

/** A marker at track second `u`; M puts one at the playhead, so it shows M when that's where `u` is. */
const addMarker = (state: MenuState, u: number): MenuEntry => {
  const anchor = markerAnchorAt(state.clock, u);
  return {
    kind: "item",
    id: "add-marker",
    ...keyIf(anchor.insertion === undefined && atPlayhead(state, anchor.at), keysOf(state).marker),
    command: { type: "add-marker", anchor },
  };
};

/** The speed a range plays at — its media's and its copies' — or null when they differ (or it has none). */
export function rangeRate(clock: TrackClock, parts: RangeParts): number | null {
  const rates: number[] = [];
  if (parts.base) for (const piece of clock.rates.split(parts.base.start, parts.base.end)) rates.push(piece.rate);
  for (const c of parts.inserts) if (isCopy(c.span.insertion)) rates.push(c.span.insertion.fill.rate);
  return rates.length > 0 && rates.every((r) => Math.abs(r - rates[0]) < 1e-3) ? rates[0] : null;
}

function speedEntry(range: TrackRange, current: number | null): MenuEntry {
  return {
    kind: "speed",
    range,
    current,
    options: MENU_SPEEDS.map((rate) => ({
      rate,
      current: current !== null && Math.abs(current - rate) < 1e-3,
      command: { type: "speed", range, rate },
    })),
  };
}

/** The entries for a range of the track: the selection, or a copy (with `split`: Split Here in it). */
function rangeEntries(state: MenuState, range: TrackRange, split: MenuEntry[] = []): MenuEntry[] {
  const { clock, edit, cuts } = state;
  const keys = keysOf(state);
  const span = rangeTrack(clock, range);
  const e0 = anchorEdited({ edit }, range.from);
  const e1 = anchorEdited({ edit }, range.to);
  if (!span || e0 === null || e1 === null) return [];
  const [start, end] = e0 <= e1 ? [e0, e1] : [e1, e0];
  const parts = rangeParts(clock, span.start, span.end);
  const base = parts.base;
  // Restore where it brings something back, as the store's restoreRange does: words come back whole, so
  // part of a deleted word in a cut is nothing to restore.
  const anyCut =
    !!base &&
    cuts.some((c) => c.end > base.start + EPS && c.start < base.end - EPS) &&
    restoreRangesResult(state.words as Word[], state.manualCuts as ManualCut[], [base], 0) !== null;
  const plays = end - start > 1e-3;
  const media = rangeSoundSpans(parts).length > 0;
  const sound = plays && media ? soundTarget(state, range) : null;
  return tidy([
    ...(plays
      ? [
          { kind: "item" as const, id: "play-range" as const, ...keyIf(true, keys.playRange), command: { type: "play" as const, window: rangeWindow(start, end) } },
          playAround(state, start, end),
        ]
      : []),
    SEP,
    ...split,
    lengths((seconds) => ({ type: "range-pause", range, seconds })),
    addMarker(state, span.start),
    SEP,
    ...(plays && media
      ? [
          { kind: "item" as const, id: "duplicate" as const, ...keyIf(true, keys.duplicate), command: { type: "duplicate" as const, range } },
          ...(span.start > EPS ? [{ kind: "item" as const, id: "move-to-start" as const, command: { type: "move-to-start" as const, range } }] : []),
          { kind: "item" as const, id: "copy-to-start" as const, command: { type: "copy-to-start" as const, range } },
        ]
      : []),
    SEP,
    ...(plays && media ? [speedEntry(range, rangeRate(clock, parts))] : []),
    ...(sound ? soundEntries(state.regions, sound, keys) : []),
    SEP,
    ...(anyCut
      ? [{ kind: "item" as const, id: "restore" as const, command: { type: "range-restore" as const, range }, preview: { kind: "restore" as const, ranges: [base!] } }]
      : []),
    ...(plays
      ? [
          {
            kind: "item" as const,
            id: "delete-range" as const,
            ...keyIf(true, keys.delete),
            destructive: true,
            command: { type: "range-delete" as const, range },
            ...(base ? { preview: { kind: "cut" as const, ranges: [base] } } : {}),
          },
        ]
      : []),
  ]);
}

/** The entries for `state.target`, in order; empty when nothing applies. */
export function timelineMenu(state: MenuState): MenuEntry[] {
  const { target, words, clips, cuts, sceneBoundaries, pauses, regions, duration, playhead, edit } = state;
  const keys = keysOf(state);
  // S splits at the playhead, P adds a pause between words there.
  const splitAt = (t: number): MenuEntry[] =>
    canSplitAt(t, duration, cuts as TimeRange[], sceneBoundaries as SceneBoundary[])
      ? [{ kind: "item", id: "split", ...keyIf(atPlayhead(state, t), keys.split), command: { type: "split", at: t } }]
      : [];
  const pAt = pausePointOfP(state);
  const pauseAt = (at: number): MenuEntry =>
    lengths((seconds) => ({ type: "add-pause", at, seconds }), pAt !== null && Math.abs(pAt - at) < PLAYHEAD_EPS ? keys.pause : undefined);

  switch (target.kind) {
    case "range":
      return state.range ? rangeEntries(state, state.range) : [];
    case "copy": {
      const copy = pauses.find((p) => p.id === target.id);
      return copy ? rangeEntries(state, insertionRange(copy), splitInsertionEntry(state, copy, target.offset)) : [];
    }
    case "insertion-split": {
      const first = pauses.find((p) => p.id === target.first);
      const second = pauses.find((p) => p.id === target.second);
      if (!first || !second) return [];
      const copies = isCopy(first);
      const at = edit.atInsertion(second.id, 0);
      return tidy([
        // A pause between a copy's halves: what dragging a split's grip open does on the recording.
        ...(copies ? [lengths((seconds) => ({ type: "range-pause", range: insertionRange(first), seconds }))] : []),
        SEP,
        {
          kind: "item",
          id: copies ? "join-copies" : "join-pauses",
          command: { type: "join-insertions", first: first.id, second: second.id },
          preview: { kind: "join-insertions", first: first.id, second: second.id },
        },
        SEP,
        // ⇧/ plays around the pause or copy the playhead is in, not this point: no key.
        ...(at !== null ? [playAround(state, at, undefined, false)] : []),
      ]);
    }
    case "marker": {
      const marker = state.markers.find((m) => m.id === target.id);
      if (!marker) return [];
      return [
        { kind: "item", id: "rename-marker", shortcut: keys.rename, command: { type: "rename-marker", id: marker.id } },
        playAround(state, markerEdited(marker, pauses, edit)),
        SEP,
        { kind: "item", id: "delete-marker", ...keyIf(true, keys.delete), destructive: true, command: { type: "delete-marker", id: marker.id } },
      ];
    }
    case "pause": {
      const pause = pauses.find((p) => p.id === target.id);
      if (!pause) return [];
      const split = sceneBoundaries.find((b) => Math.abs(b.time - pause.point) < 1e-6);
      const from = edit.atInsertion(pause.id, 0);
      const to = edit.atInsertion(pause.id, pause.duration);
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
        SEP,
        ...splitInsertionEntry(state, pause, target.offset),
        ...(split
          ? [{ kind: "item" as const, id: "join" as const, command: { type: "join" as const, id: split.id }, preview: { kind: "join" as const, id: split.id } }]
          : []),
        SEP,
        ...(from !== null && to !== null ? [playAround(state, from, to)] : []),
        SEP,
        {
          kind: "item",
          id: "delete-pause",
          ...keyIf(true, keys.delete),
          destructive: true,
          command: { type: "delete-pause", id: pause.id },
          preview: { kind: "remove-pause", id: pause.id },
        },
      ]);
    }
    case "split":
      return tidy([
        pauseAt(target.time),
        SEP,
        { kind: "item", id: "join", command: { type: "join", id: target.id }, preview: { kind: "join", id: target.id } },
        SEP,
        playAround(state, edit.toEdited(target.time, "after"), undefined, atPlayhead(state, target.time)),
      ]);
    case "cut": {
      const cut = cuts[target.index];
      if (!cut) return [];
      return [
        {
          kind: "item",
          id: "restore",
          ...keyIf(true, keys.delete),
          command: { type: "restore-cut", index: target.index },
          preview: { kind: "restore", ranges: [{ start: cut.start, end: cut.end }] },
        },
        SEP,
        playAround(state, edit.toEdited(cut.end, "after")),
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
            ...keyIf(true, keys.delete),
            command: { type: "restore-word", id: word.id },
            preview: { kind: "restore", ranges: [{ start: word.start, end: word.end }] },
          },
        ];
      }
      // Between words, on the side of the word nearer the pointer.
      const edge = target.time - word.start < word.end - target.time ? word.start : word.end;
      // Selected as its menu opens: the word's range, as ⇧M finds it.
      const sound = soundTarget(state, baseRange({ start: word.start, end: word.end }, true));
      return tidy([
        ...splitAt(edge),
        pauseAt(edge),
        SEP,
        ...(sound ? soundEntries(regions, sound, keys) : []),
        SEP,
        {
          kind: "item",
          id: "delete-word",
          ...keyIf(true, keys.delete),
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
      const asRange = baseRange(range);
      const inside =
        playhead !== null && playhead > clip.start + MIN_CLIP_DURATION && playhead < clip.end - MIN_CLIP_DURATION;
      const trims: MenuEntry[] = inside
        ? [
            {
              kind: "item",
              id: "trim-start",
              ...keyIf(true, keys.trimStart),
              destructive: true,
              command: { type: "trim", edge: "in", from: clip.start, to: playhead },
              preview: { kind: "cut", ranges: [{ start: clip.start, end: playhead }] },
            },
            {
              kind: "item",
              id: "trim-end",
              ...keyIf(true, keys.trimEnd),
              destructive: true,
              command: { type: "trim", edge: "out", from: clip.end, to: playhead },
              preview: { kind: "cut", ranges: [{ start: playhead, end: clip.end }] },
            },
          ]
        : [];
      const at = pausePointNear(target.time, words);
      const u = state.clock.toTrack(target.time, "after");
      const parts = rangeParts(state.clock, state.clock.toTrack(clip.start, "after"), state.clock.toTrack(clip.end, "before"));
      // Its media and what the copies in it play, as ⇧M finds it (the clip is selected as its menu opens, and stays so).
      const sound = soundTarget(state, asRange, clip.index);
      return tidy([
        playAround(state, edit.toEdited(target.time, "after"), undefined, atPlayhead(state, target.time)),
        SEP,
        ...splitAt(at),
        pauseAt(at),
        addMarker(state, u),
        SEP,
        ...trims,
        SEP,
        { kind: "item", id: "duplicate", ...keyIf(true, keys.duplicate), command: { type: "duplicate", range: asRange } },
        ...(clip.start > EPS ? [{ kind: "item" as const, id: "move-to-start" as const, command: { type: "move-to-start" as const, range: asRange } }] : []),
        { kind: "item", id: "copy-to-start", command: { type: "copy-to-start", range: asRange } },
        SEP,
        speedEntry(asRange, rangeRate(state.clock, parts)),
        ...(sound ? soundEntries(regions, sound, keys) : []),
        SEP,
        {
          kind: "item",
          id: "delete-clip",
          ...keyIf(true, keys.delete),
          destructive: true,
          command: { type: "delete-clip", index: clip.index },
          preview: { kind: "cut", ranges: [range] },
        },
      ]);
    }
    case "empty":
      return [];
  }
}
