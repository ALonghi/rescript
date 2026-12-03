/**
 * The volume changes as the timeline acts on them, as plain functions: the
 * list of changes the edit plays and stepping through it, and what the
 * change popover is open on.
 *
 * The popover targets a change by its own extent (original media seconds),
 * not by its region. Editing a change replaces its region, and setting it to
 * 0 dB removes it, but the extent stays put: a slider drag that passes
 * through 0 dB still lands on the same stretch, and so does a change over a
 * pause, where there are no words to select. No React and no store.
 */
import type { VolumeRegion } from "@/lib/audio/regions";
import type { TimeRange } from "@/lib/types";
import { clipToRanges, volumeKind, type VolumeKind, type VolumeLevel } from "../audioMarks";

/** From where [start, end) first plays to where it last does, or null when it's all cut. */
export function playedRange(start: number, end: number, keep: readonly TimeRange[]): TimeRange | null {
  const parts = clipToRanges(start, end, keep);
  if (parts.length === 0) return null;
  return { start: parts[0].start, end: parts[parts.length - 1].end };
}

/** A volume change the edit plays some of. */
export interface PlayedChange {
  region: VolumeRegion;
  kind: VolumeKind;
  /** From where it first plays to where it last does (seconds). */
  start: number;
  end: number;
}

/**
 * The changes the edit plays some of, in the order they start to play: what
 * the timeline marks and counts. A 0 dB region changes nothing (only a
 * hand-edited project has one), so it isn't one.
 */
export function playedChanges(regions: readonly VolumeRegion[], keep: readonly TimeRange[]): PlayedChange[] {
  const out: PlayedChange[] = [];
  for (const region of regions) {
    const kind = volumeKind(region);
    const played = kind ? playedRange(region.start, region.end, keep) : null;
    if (kind && played) out.push({ region, kind, start: played.start, end: played.end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * The change to go to from `t`: the first to start playing after it (`dir`
 * 1) or the last to start before it (−1), wrapping round past either end.
 * Starts within `eps` of `t` count as "here", so pressing again moves on.
 * `changes` as {@link playedChanges} gives them.
 */
export function adjacentChange(
  changes: readonly PlayedChange[],
  t: number,
  dir: 1 | -1,
  eps = 0.05
): PlayedChange | null {
  if (changes.length === 0) return null;
  if (dir > 0) return changes.find((c) => c.start > t + eps) ?? changes[0];
  for (let i = changes.length - 1; i >= 0; i--) if (changes[i].start < t - eps) return changes[i];
  return changes[changes.length - 1];
}

/** A volume change picked on the timeline: its extent when picked. */
export interface VolumeTarget {
  kind: "volume";
  start: number;
  end: number;
}

/** A mark gathering changes too close to tell apart: the extent of those it gathered. */
export interface GroupTarget {
  kind: "group";
  start: number;
  end: number;
}

export type ChangeTarget = VolumeTarget | GroupTarget;

export function volumeTarget(region: TimeRange): VolumeTarget {
  return { kind: "volume", start: region.start, end: region.end };
}

/** The group of `regions` (at least one): from the first one's start to the last one's end. */
export function groupTarget(regions: readonly TimeRange[]): GroupTarget {
  let start = Infinity;
  let end = -Infinity;
  for (const r of regions) {
    start = Math.min(start, r.start);
    end = Math.max(end, r.end);
  }
  return { kind: "group", start, end };
}

/** A new target is a new panel: a key that tells them apart. */
export function targetKey(target: ChangeTarget): string {
  return `${target.kind}:${target.start}:${target.end}`;
}

/**
 * The volume over a target: what the region under its middle sets, or the
 * recording's own (0 dB) once none does. Edits from the popover set the
 * whole extent at once, so its middle speaks for all of it.
 */
export function levelOver(regions: readonly VolumeRegion[], target: TimeRange): VolumeLevel {
  const mid = (target.start + target.end) / 2;
  const region = regions.find((r) => mid >= r.start && mid < r.end);
  if (!region) return { gainDb: 0, muted: false };
  return { gainDb: region.gainDb, muted: region.muted, ...(region.bleep ? { bleep: true } : {}) };
}

/**
 * The changes a group gathers: those whose region overlaps its extent. That
 * includes a change edited since (a new region over the same stretch), and
 * regions never overlap, so it takes in no one else.
 */
export function changesIn(changes: readonly PlayedChange[], target: GroupTarget): PlayedChange[] {
  return changes.filter((c) => c.region.end > target.start && c.region.start < target.end);
}

/**
 * Whether the mark over [markStart, markEnd) (seconds) is the one the
 * popover on `target` hangs from: the mark holding the middle of what the
 * edit plays of the target. A mark always spans from where its changes
 * first play to where they last do, so that middle is inside it, also when
 * the change is split by a cut or has been gathered with its neighbours.
 * None while nothing of the target plays.
 */
export function holdsTarget(
  target: ChangeTarget | null,
  keep: readonly TimeRange[],
  markStart: number,
  markEnd: number
): boolean {
  if (!target) return false;
  const played = playedRange(target.start, target.end, keep);
  if (!played) return false;
  const mid = (played.start + played.end) / 2;
  return mid >= markStart && mid < markEnd;
}
