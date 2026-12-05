/**
 * The frames the export shows each piece of the edit from and to, and at any
 * point of it (lib/pauseFrames.ts `exportFrames`), against the grid the
 * export renders (lib/frameGrid.ts `gridSourceFrames`, lib/captionFrames.ts
 * `captionMoments`): random edits — cuts, pauses, copies, speed ranges — at
 * 30, 29.97, 24 and 25 fps.
 * - A piece's first and last frames are its range's on the grid, however its
 *   exact length rounds to the render's milliseconds (taken from the exact
 *   length, `last` came a frame early in 140 of 22,927 pieces).
 * - The frame at a point is the one the render shows on the grid frame whose
 *   interval holds where it plays that point, with that frame's caption
 *   moment, and how long it still shows it.
 * Run: bun tests/export-frames-test.ts
 */
import { captionMoments } from "../lib/captionFrames";
import { getKeepRanges } from "../lib/edits";
import { exportGrid, type FrameRate } from "../lib/exportArgs";
import { gridSourceFrames, sourceFrameAt, TICKS_PER_SECOND } from "../lib/frameGrid";
import { placeInsertions } from "../lib/insertions";
import { exportFrames } from "../lib/pauseFrames";
import { editSequence, exportLayout, type EditSequence } from "../lib/sequence";
import { rateMap } from "../lib/speed";
import type { Insertion, SpeedRegion, TimeRange } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

const RATES: FrameRate[] = [
  { num: 30, den: 1 },
  { num: 30000, den: 1001 },
  { num: 24, den: 1 },
  { num: 25, den: 1 },
];

/** A random edit of a 20 s recording: cuts, three pauses, maybe a copy and a speed range. */
function randomEdit(): EditSequence {
  const duration = 20;
  const cuts: TimeRange[] = [];
  let t = 0.2 + rnd();
  while (t < duration - 1) {
    const len = 0.05 + rnd() * 0.8;
    cuts.push({ start: t, end: Math.min(duration, t + len) });
    t += len + 0.03 + rnd() * 1.5;
  }
  const insertions: Insertion[] = [];
  for (let k = 0; k < 3; k++) insertions.push({ id: k + 1, at: Math.round(rnd() * duration * 1000) / 1000, duration: 0.1 + rnd(), fill: { kind: "pause" } });
  if (rnd() < 0.5) {
    // A copy: as long as its source range plays.
    const start = 1 + rnd() * 15;
    const length = 0.3 + rnd();
    insertions.push({ id: 9, at: Math.round(rnd() * duration * 1000) / 1000, duration: length, fill: { kind: "range", start, end: start + length, rate: 1 } });
  }
  const regions: SpeedRegion[] = rnd() < 0.5 ? [{ id: 1, start: 3 + rnd(), end: 6 + rnd(), rate: [0.5, 1.5, 2][Math.floor(rnd() * 3)] }] : [];
  return editSequence(getKeepRanges(cuts, duration), placeInsertions(insertions, cuts, duration), rateMap(regions));
}

// --- a piece's first and last frames are its range's on the grid -----------------------------------
let checked = 0;
let points = 0;
for (const rate of RATES) {
  for (let trial = 0; trial < 300; trial++) {
    const seq = randomEdit();
    const source = { frameRate: rate, duration: 20, pictureEnd: null };
    const f = exportFrames(seq, source);
    if (!f) continue;
    const { ranges, places } = exportLayout(seq);
    const grid = exportGrid(ranges, source);
    // Pieces that are a range on their own (a copy split in two is one range: its inner boundary has no frame of its own).
    const count = new Map<number, number>();
    seq.pieces.forEach((p, i) => p.kind === "media" && count.set(places[i].range, (count.get(places[i].range) ?? 0) + 1));
    seq.pieces.forEach((p, i) => {
      if (p.kind !== "media" || count.get(places[i].range) !== 1) return;
      const s = grid.segments[places[i].range];
      if (s.frames === 0) return;
      checked++;
      const first = sourceFrameAt(grid, s, 0);
      const last = sourceFrameAt(grid, s, s.frames - 1);
      assert(f.first(i) === first, `${rate.num}/${rate.den}: piece ${i} [${p.start}, ${p.end}] x${p.rate} first ${f.first(i)}, the grid's ${first}`);
      assert(f.last(i) === last, `${rate.num}/${rate.den}: piece ${i} [${p.start}, ${p.end}] x${p.rate} last ${f.last(i)}, the grid's ${last}`);
    });

    // --- the frame at a point: the render's on the grid frame holding where it plays it -------------
    // The render's timeline, item by item: a pause opening the edit, each range's own sound, its pauses after; where
    // each starts in render ticks and on the edit, and how a point inside maps (a range by its source time).
    const rendered = gridSourceFrames(grid);
    const moment = captionMoments(grid, ranges);
    const { num, den } = grid.rate;
    for (let k = 0; k < 40; k++) {
      const i = Math.floor(rnd() * seq.pieces.length);
      const piece = seq.pieces[i];
      const offset = rnd() * piece.length;
      const s = grid.segments[places[i].range];
      let ticks: number;
      if (piece.kind === "media") {
        const sourceS = piece.start + offset * piece.rate;
        // Inside the render's own range: it cuts at its millisecond-rounded ends.
        ticks = s.at + ((sourceS - s.timing.startMs / 1000) * TICKS_PER_SECOND * s.speed.q) / s.speed.p;
        ticks = Math.min(s.at + s.timing.ticks, Math.max(s.at, ticks));
      } else if (places[i].held === "first") {
        ticks = (piece.at + offset) * TICKS_PER_SECOND;
      } else {
        // The run after the range starts where the range's last piece ends on the edit.
        const last = seq.pieces.findLast((q, j) => q.kind === "media" && places[j].range === places[i].range)!;
        ticks = s.at + s.timing.ticks + (piece.at + offset - (last.at + last.length)) * TICKS_PER_SECOND;
      }
      const shown = f.at(i, offset);
      assert(shown, `${rate.num}/${rate.den}: a frame at piece ${i} + ${offset}`);
      // The grid frame there (not within a float's noise of its edge).
      const at = (ticks * num) / (den * TICKS_PER_SECOND);
      if (Math.abs(at - Math.round(at)) < 1e-7) continue;
      const frame = Math.min(grid.frames - 1, Math.floor(at));
      points++;
      assert(shown.frame === rendered[frame], `${rate.num}/${rate.den}: piece ${i} + ${offset.toFixed(4)}: ${shown.frame}, the render's ${rendered[frame]} (grid frame ${frame})`);
      assert(Math.abs(shown.moment - moment(frame)) < 1e-9, `${rate.num}/${rate.den}: piece ${i} + ${offset.toFixed(4)}: its caption's moment`);
      assert(Math.abs(shown.time - ((2 * shown.frame + 1) * den) / (2 * num)) < 1e-12, "waited on at its middle");
      const left = frame === grid.frames - 1 && at >= grid.frames ? 0 : ((frame + 1) * den) / num - ticks / TICKS_PER_SECOND;
      assert(Math.abs(shown.left - left) < 2e-4, `${rate.num}/${rate.den}: piece ${i}: ${shown.left} s left of it, ${left}`);
    }
  }
}
console.log(`first and last frames: ok (${checked} pieces)`);
console.log(`the frame at a point: ok (${points} points)`);

// --- the frame at a point, where it isn't the one holding the playhead's own time -----------------------------
{
  // 29.97 fps, a cut at [3, 3.4]: the range after it starts at edited 3.0 s, on grid frame 90 (3.0 s is 89.91 frames,
  // rounded); grid frame 89 (from 2.9696 s) is the range before's last.
  const ntsc = { num: 30000, den: 1001 };
  const seq = editSequence(getKeepRanges([{ start: 3, end: 3.4 }], 10), placeInsertions([], [], 10), rateMap([]));
  const f = exportFrames(seq, { frameRate: ntsc, duration: 10, pictureEnd: null })!;
  const own = (t: number) => Math.floor(t * (30000 / 1001) + 1e-6);
  // A millisecond past the cut (a click on its first word): grid frame 89, the frame before the cut — not 101, the
  // one holding the playhead's time.
  const atCut = f.at(1, 0.001)!;
  assert(own(3.401) === 101 && atCut.frame === 89, `at the cut: the export's 89 (${atCut.frame}), not 101`);
  // It shows that one up to grid frame 90 (3.003 s): 2 ms on.
  assert(Math.abs(atCut.left - (90 * 1001) / 30000 + 3.001) < 2e-4, `${atCut.left} s of it left`);
  // 70 ms in (3.07 s, 0.8 % into grid frame 92): the export shows 104, from that frame's middle; the playhead's own
  // time is still in 103.
  const inside = f.at(1, 0.07)!;
  assert(own(3.47) === 103 && inside.frame === 104, `70 ms in: the export's 104 (${inside.frame}), not 103`);
  // 40 ms in, both agree: 103.
  assert(own(3.44) === 103 && f.at(1, 0.04)!.frame === 103, "40 ms in: the same frame");
  console.log("the export's frame, not the playhead's own: ok");
}

console.log("ALL EXPORT FRAMES TESTS PASSED");
