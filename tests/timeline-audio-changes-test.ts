/**
 * The volume changes as the timeline acts on them
 * (components/timeline/audio/changes.ts): the list it counts and steps
 * through (wrapping round), and what the change popover targets: a change
 * by its own extent, which outlives the region it started as, and the one
 * mark it hangs from.
 * Run: bun tests/timeline-audio-changes-test.ts
 */
import { applyVolumeChange, type VolumeChange, type VolumeRegion } from "../lib/audio/regions";
import type { TimeRange } from "../lib/types";
import { layoutChangeMarks } from "../components/timeline/audioMarks";
import {
  adjacentChange,
  changesIn,
  groupTarget,
  holdsTarget,
  levelOver,
  playedChanges,
  playedRange,
  targetKey,
  volumeTarget,
} from "../components/timeline/audio/changes";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

let nextId = 1;
function region(start: number, end: number, level: number | "muted"): VolumeRegion {
  return { id: nextId++, start, end, gainDb: level === "muted" ? 0 : level, muted: level === "muted" };
}
const ALL: TimeRange[] = [{ start: 0, end: 60 }];
const starts = (list: Array<{ start: number }> | null) => (list ?? []).map((c) => c.start).join(",");

// --- Where a stretch plays --------------------------------------------------------

assert(playedRange(2, 3, [{ start: 0, end: 2 }, { start: 3, end: 9 }]) === null, "all cut: it doesn't play");
{
  const played = playedRange(1, 6, [{ start: 0, end: 2 }, { start: 3, end: 4 }, { start: 5, end: 9 }]);
  assert(played?.start === 1 && played.end === 6, "split by cuts: first to last played moment");
  const tail = playedRange(1, 6, [{ start: 2, end: 4 }]);
  assert(tail?.start === 2 && tail.end === 4, "cut at both ends: what's left");
}

// --- The list of changes ----------------------------------------------------------

{
  const keep = [{ start: 0, end: 10 }, { start: 12, end: 60 }];
  const regions = [
    region(20, 21, "muted"),
    region(2, 3, 6),
    region(10.5, 11.5, -6), // entirely cut
    region(5, 6, 0), // 0 dB: changes nothing
    region(11, 14, -3), // starts inside the cut
  ];
  const changes = playedChanges(regions, keep);
  assert(starts(changes) === "2,12,20", `in the order they start to play: ${starts(changes)}`);
  assert(changes.map((c) => c.kind).join() === "louder,quieter,muted", "with their kinds");
  assert(changes[1].region.start === 11 && changes[1].end === 14, "a change starting in a cut starts where it plays");
  assert(playedChanges([], keep).length === 0, "none");
}

// --- Previous and next, wrapping round ------------------------------------------------

{
  const changes = playedChanges([region(2, 3, 6), region(8, 9, -6), region(15, 16, "muted")], ALL);
  const next = (t: number) => adjacentChange(changes, t, 1)?.start;
  const prev = (t: number) => adjacentChange(changes, t, -1)?.start;
  assert(next(0) === 2 && next(5) === 8 && next(9) === 15, "next: the first to start after the playhead");
  assert(prev(20) === 15 && prev(10) === 8 && prev(5) === 2, "previous: the last to start before it");
  assert(next(2) === 8 && prev(8) === 2, "at a change's start, pressing again moves on");
  assert(next(2.03) === 8 && prev(8.04) === 2, "a hair past its start still counts as there");
  assert(next(15) === 2 && next(30) === 2, "past the last: round to the first");
  assert(prev(2) === 15 && prev(0) === 15, "before the first: round to the last");
  assert(adjacentChange([], 3, 1) === null && adjacentChange([], 3, -1) === null, "nothing to step to");
  const one = playedChanges([region(4, 5, 6)], ALL);
  assert(adjacentChange(one, 4, 1)?.start === 4 && adjacentChange(one, 4, -1)?.start === 4, "one change: itself");
}

// --- Targets: a change by its own extent ------------------------------------------------

{
  const r = region(2, 4, 6);
  const target = volumeTarget(r);
  assert(target.kind === "volume" && target.start === 2 && target.end === 4, "the region's extent");
  const group = groupTarget([region(10, 11, 6), region(11.2, 11.4, "muted"), region(11.5, 12, -6)]);
  assert(group.kind === "group" && group.start === 10 && group.end === 12, "a group spans what it gathers");
  assert(targetKey(target) !== targetKey({ ...target, kind: "group" }), "a group and a change over the same stretch differ");
  assert(targetKey(target) === targetKey(volumeTarget({ start: 2, end: 4 })), "the same stretch, the same key");
  assert(targetKey(target) !== targetKey(volumeTarget({ start: 2, end: 4.5 })), "another stretch, another key");
}

{
  // What the store's setRangeVolume does, on the regions alone.
  let regions: VolumeRegion[] = [region(2, 4, 6), region(4, 5, -3)];
  let id = 100;
  const setRange = (range: TimeRange, change: VolumeChange) => {
    const next = applyVolumeChange(regions, [range], change, id);
    regions = next.regions;
    id = next.nextId;
  };
  const target = volumeTarget(regions[0]);
  assert(levelOver(regions, target).gainDb === 6, "its level");

  // A slider drag through 0 dB: the region goes, and the extent brings it back.
  setRange(target, { gainDb: 0, muted: false });
  assert(regions.length === 1 && regions.some((r) => r.start === 4), "0 dB removes the region");
  const original = levelOver(regions, target);
  assert(original.gainDb === 0 && !original.muted, "the recording's level once it's gone");
  setRange(target, { gainDb: -2, muted: false });
  const back = regions.find((r) => r.start === 2);
  assert(back && back.end === 4 && back.gainDb === -2, "the same stretch, at the new level");
  assert(levelOver(regions, target).gainDb === -2, "read back through the target");
  assert(regions.find((r) => r.start === 4)?.gainDb === -3, "the neighbour untouched");

  // Matching the neighbour joins them, and the target still reads and sets its own stretch.
  setRange(target, { gainDb: -3, muted: false });
  assert(regions.length === 1 && regions.some((r) => r.start === 2 && r.end === 5), "one region now");
  assert(levelOver(regions, target).gainDb === -3, "the target reads the joined region");
  setRange(target, { gainDb: 0, muted: true });
  const muted = regions.find((r) => r.start === 2);
  assert(muted?.muted && muted.end === 4, "and splits its own stretch out again");
  assert(regions.find((r) => r.start === 4)?.gainDb === -3, "leaving the rest as it was");
}

{
  // A change over a pause, with no words in it, is a stretch like any other.
  let regions: VolumeRegion[] = [region(6.1, 6.4, "muted")];
  const pause = volumeTarget(regions[0]);
  regions = applyVolumeChange(regions, [pause], { gainDb: -6, muted: false }, 200).regions;
  assert(regions.length === 1 && regions[0].start === 6.1 && regions[0].gainDb === -6, "adjusted, not only reset");
  assert(levelOver(regions, pause).gainDb === -6 && !levelOver(regions, pause).muted, "unmuted at −6 dB");
}

{
  // A group lists the changes in its extent, an edited one included, and no one else.
  const a = region(10, 11, 6);
  const b = region(11.2, 11.4, "muted");
  const outside = region(12.5, 13, -6);
  const group = groupTarget([a, b]);
  let regions = [a, b, outside];
  assert(starts(changesIn(playedChanges(regions, ALL), group)) === "10,11.2", "its own changes");
  regions = applyVolumeChange(regions, [volumeTarget(b)], { gainDb: 3, muted: false }, 300).regions;
  const listed = changesIn(playedChanges(regions, ALL), group);
  assert(starts(listed) === "10,11.2" && listed[1].region.gainDb === 3 && listed[1].region.id !== b.id, "edited: a new region, still listed");
}

// --- Which mark the popover hangs from -------------------------------------------------

{
  const keep = [{ start: 0, end: 3.5 }, { start: 4, end: 60 }];
  const target = volumeTarget({ start: 2, end: 5 }); // plays 2–3.5 and 4–5: middle 3.5
  assert(holdsTarget(target, keep, 2, 5), "the mark over it");
  assert(!holdsTarget(target, keep, 5, 6) && !holdsTarget(target, keep, 1, 2), "not its neighbours");
  assert(!holdsTarget(null, keep, 0, 60), "nothing open");
  assert(!holdsTarget(volumeTarget({ start: 3.6, end: 3.9 }), keep, 0, 60), "nothing of it plays");
  // Its end cut away: the middle of what plays, not of the region, is inside the mark.
  const endCut = volumeTarget({ start: 2, end: 6 });
  const shortKeep = [{ start: 0, end: 3 }, { start: 10, end: 60 }];
  assert(holdsTarget(endCut, shortKeep, 2, 3), "the mark over what plays of it");
}

{
  // Every change's popover hangs from exactly one mark, the one standing for it, at any zoom,
  // with cuts splitting changes and neighbours gathering.
  const regions = [
    region(1, 1.4, 6),
    region(1.45, 1.7, "muted"),
    region(2, 5, -6),
    region(6, 6.3, 3),
    region(6.35, 6.5, -12),
    region(9, 12, "muted"),
    region(20, 20.2, 6),
  ];
  const keep = [{ start: 0, end: 3 }, { start: 3.2, end: 11 }, { start: 11.5, end: 60 }];
  for (const pps of [0.5, 2, 8, 20, 60, 200, 1000]) {
    const marks = layoutChangeMarks(regions, keep, pps);
    for (const r of regions) {
      const target = volumeTarget(r);
      const holding = marks.filter((m) => holdsTarget(target, keep, m.x / pps, (m.x + m.width) / pps));
      assert(holding.length === 1, `${pps} px/s: ${r.start}–${r.end} hangs from ${holding.length} marks`);
      assert(holding[0].ids.includes(r.id), `${pps} px/s: from its own mark`);
    }
    for (const mark of marks.filter((m) => m.count > 1)) {
      const group = groupTarget(regions.filter((r) => mark.ids.includes(r.id)));
      const holding = marks.filter((m) => holdsTarget(group, keep, m.x / pps, (m.x + m.width) / pps));
      assert(holding.length === 1 && holding[0] === mark, `${pps} px/s: a group hangs from its own mark`);
    }
  }
}

// A bleep reads back as one, and changing its level makes it a plain change.
{
  const bleep: VolumeRegion = { id: 1, start: 6, end: 7, gainDb: 0, muted: true, bleep: true };
  const target = volumeTarget(bleep);
  const level = levelOver([bleep], target);
  assert(level.muted && level.bleep === true, "a bleep's level says so");
  const next = applyVolumeChange([bleep], [target], { gainDb: -6, muted: false }, 2);
  const turned = levelOver(next.regions, target);
  assert(!turned.muted && turned.gainDb === -6 && !turned.bleep, "set to -6 dB: no longer a bleep");
}

console.log("ALL TIMELINE AUDIO CHANGES TESTS PASSED");
