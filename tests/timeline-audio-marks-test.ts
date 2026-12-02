/**
 * The timeline's audio marks (components/timeline/audioMarks.ts): where volume
 * changes and leveling passages are drawn at a zoom level, how marks join,
 * gather and stay visible zoomed out, and what their labels show and say.
 * Run: bun tests/timeline-audio-marks-test.ts
 */
import type { LevelingPassage } from "../lib/audio/leveler";
import type { VolumeRegion } from "../lib/audio/regions";
import { translate } from "../lib/i18n";
import type { TimeRange } from "../lib/types";
import {
  clipToRanges,
  estimateTextPx,
  gainText,
  labelWidth,
  layoutLevelingTints,
  layoutVolumeMarks,
  LABEL_INSET_PX,
  MIN_MARK_PX,
  SOLO_MIN_PX,
  subtractRanges,
  tintStep,
  volumeKind,
  volumeLabel,
  volumeTitle,
  type VolumeMark,
} from "../components/timeline/audioMarks";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const MINUS = "−";
const NBSP = " ";

const show = (ranges: readonly TimeRange[]) => ranges.map((r) => `${r.start}-${r.end}`).join(",");

let nextId = 1;
function region(start: number, end: number, level: number | "muted"): VolumeRegion {
  return { id: nextId++, start, end, gainDb: level === "muted" ? 0 : level, muted: level === "muted" };
}
function passage(start: number, end: number, gainDb: number): LevelingPassage {
  return { start, end, gainDb };
}
/** One minute, nothing cut. */
const ALL: TimeRange[] = [{ start: 0, end: 60 }];

// --- Ranges -----------------------------------------------------------------

assert(
  show(clipToRanges(1, 5, [{ start: 0, end: 2 }, { start: 3, end: 4 }, { start: 6, end: 8 }])) === "1-2,3-4",
  "clip keeps the parts inside"
);
assert(clipToRanges(2, 3, [{ start: 0, end: 2 }, { start: 3, end: 4 }]).length === 0, "touching edges are outside");
assert(clipToRanges(1, 2, []).length === 0, "nothing kept, nothing clipped");
assert(
  show(subtractRanges([{ start: 0, end: 10 }], [{ start: 2, end: 3 }, { start: 5, end: 6 }])) === "0-2,3-5,6-10",
  "holes come out"
);
assert(
  show(subtractRanges([{ start: 0, end: 4 }, { start: 6, end: 10 }], [{ start: 3, end: 7 }])) === "0-3,7-10",
  "a hole across two ranges trims both"
);
assert(show(subtractRanges([{ start: 0, end: 4 }], [{ start: 0, end: 4 }])) === "", "a hole can take a whole range");

// --- Volume kinds -----------------------------------------------------------

assert(volumeKind({ muted: true, gainDb: 6 }) === "muted", "muted wins");
assert(volumeKind({ muted: false, gainDb: 6 }) === "louder", "louder");
assert(volumeKind({ muted: false, gainDb: -3 }) === "quieter", "quieter");
assert(volumeKind({ muted: false, gainDb: 0 }) === null, "0 dB changes nothing");

// --- Volume marks -------------------------------------------------------------

{
  const r = region(2, 4, 6);
  const [mark, ...rest] = layoutVolumeMarks([r], ALL, 50);
  assert(rest.length === 0, "one region, one mark");
  assert(mark.key === `volume-${r.id}`, "keyed by region");
  assert(mark.x === 100 && mark.width === 100 && mark.start === 2, `x = time × pps: ${mark.x} ${mark.width}`);
  assert(mark.count === 1 && mark.level?.gainDb === 6 && !mark.level.muted, "its level");
  assert(mark.pieces.length === 1 && mark.pieces[0].kind === "louder", "one louder piece");
}

assert(layoutVolumeMarks([region(1, 2, 6)], ALL, 0).length === 0, "no scale, no marks");
assert(layoutVolumeMarks([region(1, 2, 0)], ALL, 50).length === 0, "a 0 dB region isn't marked");

{
  // Under a cut from 3 to 3.5 s: the mark stops at the cut's edges.
  const keep = [{ start: 0, end: 3 }, { start: 3.5, end: 60 }];
  const [mark] = layoutVolumeMarks([region(2, 5, "muted")], keep, 50);
  assert(mark.pieces.length === 2, `split by the cut: ${mark.pieces.length}`);
  assert(mark.pieces[0].x === 100 && mark.pieces[0].width === 50, "first part up to the cut");
  assert(mark.pieces[1].x === 175 && mark.pieces[1].width === 75, "second part after it");
  assert(mark.x === 100 && mark.width === 150, "the mark spans both");
  // Zoomed out the cut is under a pixel: one piece, and the mark keeps its minimum width.
  const [far] = layoutVolumeMarks([region(2, 5, "muted")], keep, 1);
  assert(far.pieces.length === 1 && far.width === MIN_MARK_PX, "a sub-pixel cut doesn't split the mark");
}

{
  const keep = [{ start: 0, end: 2 }, { start: 5, end: 60 }];
  assert(layoutVolumeMarks([region(3, 4, "muted")], keep, 50).length === 0, "a change that's all cut isn't marked");
  const [mark] = layoutVolumeMarks([region(1, 6, 6)], [{ start: 2, end: 60 }], 50);
  assert(mark.start === 2, "a mark starts where the change starts to play");
}

{
  // Zoomed out: half a second at 2 px/s is 1 px, drawn MIN_MARK_PX wide about its centre.
  const [mark] = layoutVolumeMarks([region(10, 10.5, -6)], ALL, 2);
  assert(mark.width === MIN_MARK_PX && near(mark.x, 20.5 - MIN_MARK_PX / 2), `min width: ${mark.x} ${mark.width}`);
  assert(mark.pieces.length === 1 && mark.pieces[0].width === MIN_MARK_PX, "its piece too");
  assert(mark.pieces[0].kind === "quieter", "in its own style");
}

{
  // Same level, (nearly) touching: one mark.
  const marks = layoutVolumeMarks([region(1, 2, 6), region(2.01, 3, 6)], ALL, 50);
  assert(marks.length === 1 && marks[0].count === 2, `same level joins: ${marks.length}`);
  assert(marks[0].level?.gainDb === 6 && marks[0].width === 100, "keeping the level");
  assert(marks[0].pieces.length === 1, "and drawn as one line");
}

{
  // Different levels touching, both wide enough to tell apart: two marks.
  const marks = layoutVolumeMarks([region(2, 3, "muted"), region(1, 2, 6)], ALL, 50);
  assert(marks.length === 2, "wide neighbours stay apart");
  assert(marks[0].level?.gainDb === 6 && marks[1].level?.muted, "in time order");
}

{
  // The same two zoomed out (5 px each): gathered into one mark of mixed levels.
  const [mark, ...rest] = layoutVolumeMarks([region(1, 2, 6), region(2, 3, "muted")], ALL, 5);
  assert(rest.length === 0, "narrow neighbours gather");
  assert(mark.level === null && mark.count === 2, "a mark of mixed levels");
  assert(mark.x === 5 && mark.width === 10, `spanning both: ${mark.x} ${mark.width}`);
  assert(mark.pieces.map((p) => p.kind).join() === "louder,muted", "each part in its own style");
  assert(mark.start === 1, "clicking goes to the first change");
}

{
  // A narrow change touching a wide one doesn't swallow it.
  const marks = layoutVolumeMarks([region(1, 1.1, 6), region(1.1, 3, "muted")], ALL, 50);
  assert(marks.length === 2 && marks[1].level?.muted, "a wide change keeps its own mark");
  assert(5 < SOLO_MIN_PX, "(5 px is narrow)");
}

{
  // Nor through a narrow change at its own level that joined it.
  const marks = layoutVolumeMarks([region(1, 2, 6), region(2.02, 2.06, 6), region(2.06, 2.1, "muted")], ALL, 50);
  assert(marks.length === 2, `the wide mark doesn't gather: ${marks.length}`);
  assert(marks[0].level?.gainDb === 6 && marks[0].count === 2 && marks[1].level?.muted, "+6 dB (twice), then muted");
}

{
  // A run of narrow changes gathers into one mark, however long the run gets.
  const run = [0, 1, 2, 3, 4].map((i) => region(1 + i * 0.1, 1.1 + i * 0.1, i % 2 ? "muted" : 3));
  const marks = layoutVolumeMarks(run, ALL, 50);
  assert(marks.length === 1 && marks[0].count === 5, `one mark for the run: ${marks.length}`);
  assert(near(marks[0].width, 25), "25 px wide");
}

{
  const marks = layoutVolumeMarks([region(1, 1.05, 6), region(5, 5.05, "muted")], ALL, 50);
  assert(marks.length === 2, "narrow changes far apart stay apart");
}

{
  // Gathered and still under the minimum: drawn in the kind that covers most of it.
  const [mark] = layoutVolumeMarks([region(1, 2, 6), region(2, 5, "muted")], ALL, 0.5);
  assert(mark.level === null && mark.width === MIN_MARK_PX, "narrow mixed mark");
  assert(mark.pieces.length === 1 && mark.pieces[0].kind === "muted", "muted covers most");
}

// --- Labels -------------------------------------------------------------------

assert(gainText(6) === `+6${NBSP}dB`, `gain label: ${gainText(6)}`);
assert(gainText(-4.2) === `${MINUS}4${NBSP}dB`, "a real minus sign");
assert(gainText(0.2) === `0${NBSP}dB` && gainText(-0.4) === `0${NBSP}dB`, "never −0");
assert(gainText(5.6, false) === "+6", "without the unit");
assert(gainText(Number.NaN) === `0${NBSP}dB`, "NaN reads 0");

assert(estimateTextPx("已静音") === 30, "CJK is a full em");
assert(estimateTextPx("Muted") === 31, "Latin about 0.62 em");
assert(labelWidth({ icon: true, text: null }) === 18, "an icon alone");

const markOf = (r: VolumeRegion, pps: number, keep = ALL): VolumeMark => layoutVolumeMarks([r], keep, pps)[0];

{
  const wide = volumeLabel(markOf(region(2, 4, 6), 50), "Muted");
  assert(wide?.text === `+6${NBSP}dB` && !wide.icon, "room for the gain and its unit");
  assert(wide.x === 100 + LABEL_INSET_PX, "inset from the start of the change");
  // 30 px: no room for "+6 dB" (36 px), room for "+6".
  assert(volumeLabel(markOf(region(2, 2.6, 6), 50), "Muted")?.text === "+6", "short when tight");
  assert(volumeLabel(markOf(region(2, 2.4, 6), 50), "Muted") === null, "none when there's no room");
}

{
  const full = volumeLabel(markOf(region(2, 4, "muted"), 50), "Muted");
  assert(full?.icon && full.text === "Muted", "muted: icon and word");
  const tight = volumeLabel(markOf(region(2, 2.6, "muted"), 50), "Muted");
  assert(tight?.icon && tight.text === null, "muted: the icon alone when tight");
  assert(volumeLabel(markOf(region(2, 2.4, "muted"), 50), "Muted") === null, "muted: none when too narrow");
  const long = volumeLabel(markOf(region(2, 3.4, "muted"), 50), "Silenciado");
  assert(long?.icon && long.text === null, "a long word falls back to the icon");
}

{
  // The label goes in the first part of the change with room for it, not over a cut.
  const keep = [{ start: 0, end: 2.1 }, { start: 2.6, end: 60 }];
  const label = volumeLabel(markOf(region(2, 4, "muted"), 50, keep), "Muted");
  assert(label?.x === 130 + LABEL_INSET_PX, `after the cut: ${label?.x}`);
}

{
  const gathered = layoutVolumeMarks([region(1, 2, 6), region(2, 3, "muted")], ALL, 5)[0];
  assert(volumeLabel(gathered, "Muted") === null, "a mark of mixed levels has no label");
}

{
  // Scrolled into a long change, its label stays in view, then the change's end pushes it out.
  const mark = markOf(region(2, 6, 6), 50); // 100–300 px; "+6 dB" is 36 px
  assert(volumeLabel(mark, "Muted", 0)?.x === 103, "in view: at the start");
  assert(volumeLabel(mark, "Muted", 150)?.x === 153, "scrolled past the start: at the view's edge");
  assert(volumeLabel(mark, "Muted", 280)?.x === 300 - LABEL_INSET_PX - 36, "held inside the change");
  assert(volumeLabel(mark, "Muted", 500)?.x === 261, "scrolled past it: where it last was");
}

{
  // A label pushed out of one part moves to the next part with room.
  const keep = [{ start: 0, end: 3 }, { start: 3.5, end: 60 }];
  const mark = markOf(region(2, 5, "muted"), 50, keep); // 100–150 and 175–250 px
  const first = volumeLabel(mark, "Muted", 0);
  assert(first?.x === 103 && first.text === null, "the first part only fits the icon");
  const next = volumeLabel(mark, "Muted", 140);
  assert(next?.x === 178 && next.text === "Muted", `the next part, in full: ${next?.x}`);
}

{
  const en = (m: VolumeMark) => {
    const title = volumeTitle(m);
    return translate("en", title.key, title.params);
  };
  assert(en(markOf(region(2, 4, 6), 50)) === `Volume +6${NBSP}dB`, "louder title");
  assert(en(markOf(region(2, 4, -12), 50)) === `Volume ${MINUS}12${NBSP}dB`, "quieter title");
  assert(en(markOf(region(2, 4, "muted"), 50)) === "Muted: sound removed, time kept", "muted title");
  const gathered = layoutVolumeMarks([region(1, 2, 6), region(2, 3, "muted")], ALL, 5)[0];
  assert(en(gathered) === "2 volume changes. Zoom in to see each one.", "gathered title");
  const de = volumeTitle(markOf(region(2, 4, 6), 50));
  assert(translate("de", de.key, de.params) === `Lautstärke +6${NBSP}dB`, "translated");
}

// --- Leveling tints -------------------------------------------------------------

assert(tintStep(2) === 1 && tintStep(4.9) === 1, "up to 5 dB: light");
assert(tintStep(5) === 2 && tintStep(-8.9) === 2, "5 to 9 dB: medium");
assert(tintStep(9) === 3 && tintStep(-15) === 3, "9 dB and up: strong");

{
  const [tint, ...rest] = layoutLevelingTints([passage(0, 2, 6)], ALL, [], 10);
  assert(rest.length === 0 && tint.x === 0 && tint.width === 20, "x = time × pps");
  assert(tint.lift && tint.step === 2, "lifted, medium");
  const [lowered] = layoutLevelingTints([passage(1, 2, -6)], ALL, [], 10);
  assert(!lowered.lift, "lowered");
}

assert(layoutLevelingTints([], ALL, [], 10).length === 0, "leveling off: no tints");
assert(layoutLevelingTints([passage(0, 1, 3)], ALL, [], 0).length === 0, "no scale, no tints");

{
  const keep = [{ start: 0, end: 1 }, { start: 1.5, end: 3 }];
  const tints = layoutLevelingTints([passage(0.5, 2.5, 3)], keep, [], 10);
  assert(tints.length === 2, "a cut splits a tint");
  assert(tints[0].x === 5 && tints[0].width === 5 && tints[1].x === 15 && tints[1].width === 10, "stopping at its edges");
  const far = layoutLevelingTints([passage(0.5, 2.5, 3)], keep, [], 1);
  assert(far.length === 1 && far[0].x === 0.5 && far[0].width === 2, "a cut under 1.5 px doesn't");
}

{
  const tints = layoutLevelingTints([passage(0, 4, 10)], ALL, [region(1, 2, "muted"), region(3, 3.5, 6)], 10);
  assert(tints.length === 2, `a mute takes leveling out, a volume change doesn't: ${tints.length}`);
  assert(tints[0].width === 10 && tints[1].x === 20 && tints[1].width === 20, "around the mute");
}

{
  const joined = layoutLevelingTints([passage(0, 1, 3), passage(1.1, 2, 10)], ALL, [], 10);
  assert(joined.length === 1 && joined[0].step === 3 && joined[0].width === 20, "same direction joins, strongest step");
  const apart = layoutLevelingTints([passage(0, 1, 3), passage(1, 2, -3)], ALL, [], 10);
  assert(apart.length === 2 && apart[0].lift && !apart[1].lift, "lifted and lowered stay apart");
}

{
  const [tint] = layoutLevelingTints([passage(10, 10.05, 3)], ALL, [], 1);
  assert(tint.width === 1, "never thinner than a pixel");
}

console.log("ALL TIMELINE AUDIO MARK TESTS PASSED");
