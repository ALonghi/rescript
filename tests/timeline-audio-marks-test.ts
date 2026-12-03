/**
 * The timeline's volume marks (components/timeline/audioMarks.ts): where a
 * change's bracket and label go at a zoom level, how marks join, gather and
 * stay visible zoomed out, and what their labels show and say.
 * Run: bun tests/timeline-audio-marks-test.ts
 */
import type { VolumeRegion } from "../lib/audio/regions";
import { translate } from "../lib/i18n";
import type { TimeRange } from "../lib/types";
import {
  clipToRanges,
  estimateTextPx,
  flowLabel,
  gainText,
  gatherClose,
  labelWidth,
  layoutChangeMarks,
  layoutVolumeMarks,
  MARK_LABEL,
  MARK_ROOM_PX,
  markLabel,
  MIN_MARK_PX,
  SOLO_MIN_PX,
  volumeKind,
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
/** One minute, nothing cut. */
const ALL: TimeRange[] = [{ start: 0, end: 60 }];

// --- Ranges -----------------------------------------------------------------

assert(
  show(clipToRanges(1, 5, [{ start: 0, end: 2 }, { start: 3, end: 4 }, { start: 6, end: 8 }])) === "1-2,3-4",
  "clip keeps the parts inside"
);
assert(clipToRanges(2, 3, [{ start: 0, end: 2 }, { start: 3, end: 4 }]).length === 0, "touching edges are outside");
assert(clipToRanges(1, 2, []).length === 0, "nothing kept, nothing clipped");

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
  assert(mark.ids.length === 1 && mark.ids[0] === r.id, "standing for its region");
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
  assert(marks[0].ids.length === 2 && marks[0].ids[0] < marks[0].ids[1], "standing for both regions, in time order");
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
  assert(mark.ids.length === 2, "and it knows which regions it gathers");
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

{
  // Marks starting closer than a floating label's room gather, keeping a level only if shared.
  const marks = layoutVolumeMarks([region(1, 1.2, 6), region(1.5, 1.7, "muted"), region(3, 3.2, 6)], ALL, 50);
  assert(marks.length === 3, "three marks apart"); // starting at 50, 75 and 150 px
  const close = gatherClose(marks, 30);
  assert(close.length === 2 && close[0].count === 2 && close[0].level === null, "the two close ones gather");
  assert(close[0].ids.length === 2 && close[0].width === 35 && close[1].ids.length === 1, "spanning both, with both regions");
  assert(gatherClose(marks, 20).length === 3, "far enough apart, all stay");
  const same = gatherClose(layoutVolumeMarks([region(1, 1.2, 6), region(1.5, 1.7, 6)], ALL, 50), 30);
  assert(same.length === 1 && same[0].level?.gainDb === 6, "a shared level stays");
}

{
  // The timeline gathers marks closer than the room for a label's icon.
  assert(MARK_ROOM_PX === labelWidth({ icon: true, text: null }, MARK_LABEL) + 4, "room for the icon and a gap");
  const close = layoutChangeMarks([region(1, 1.2, 6), region(1.5, 1.7, "muted")], ALL, 50); // 50 and 75 px
  assert(close.length === 1 && close[0].count === 2 && close[0].level === null, "25 px apart: one mark");
  const apart = layoutChangeMarks([region(1, 1.2, 6), region(1.6, 1.8, "muted")], ALL, 50); // 50 and 80 px
  assert(apart.length === 2, "30 px apart: two marks");
  const zoomedIn = layoutChangeMarks([region(1, 1.2, 6), region(1.5, 1.7, "muted")], ALL, 200);
  assert(zoomedIn.length === 2, "zoomed in, they part");
  assert(layoutChangeMarks([], ALL, 50).length === 0, "no changes, no marks");
}

// --- Labels -------------------------------------------------------------------

assert(gainText(6) === `+6${NBSP}dB`, `gain label: ${gainText(6)}`);
assert(gainText(-4.2) === `${MINUS}4${NBSP}dB`, "a real minus sign");
assert(gainText(0.2) === `0${NBSP}dB` && gainText(-0.4) === `0${NBSP}dB`, "never −0");
assert(gainText(5.6, false) === "+6", "without the unit");
assert(gainText(Number.NaN) === `0${NBSP}dB`, "NaN reads 0");

assert(estimateTextPx("已静音", 10) === 30, "CJK is a full em");
assert(estimateTextPx("Muted", 10) === 31, "Latin about 0.62 em");
assert(estimateTextPx(`+6${NBSP}dB`, 11) === 31, "a no-break space is narrow");
assert(labelWidth({ icon: true, text: null }, MARK_LABEL) === 23, "an icon alone: padding and icon");
assert(labelWidth({ icon: true, text: "+6" }, MARK_LABEL) === 40, "icon, gap and text");
assert(labelWidth({ icon: false, text: "+6" }, MARK_LABEL) === 26, "no icon, no gap");

const markOf = (r: VolumeRegion, pps: number, keep = ALL): VolumeMark => layoutVolumeMarks([r], keep, pps)[0];

{
  // A flowing label runs past a short change into the free track before the next mark.
  const mark = markOf(region(2, 2.4, "muted"), 50); // 100–120 px
  const metrics = { ...MARK_LABEL, insetPx: 3 };
  const options = [
    { icon: true, text: "Muted" }, // 61 px
    { icon: true, text: null }, // 23 px
  ];
  const free = flowLabel(mark, 300, options, -Infinity, metrics);
  assert(free?.text === "Muted" && free.x === 103, `runs on past its mark, inset: ${free?.x}`);
  assert(flowLabel(mark, 140, options, -Infinity, metrics)?.text === null, "short of the next mark: the icon alone");
  assert(flowLabel(mark, 125, options, -Infinity, metrics) === null, "no room at all");
  assert(flowLabel(mark, 300, options, 120, metrics) === null, "none once scrolled past");
  const long = markOf(region(2, 6, 6), 50); // 100–300 px
  const plus = [{ icon: false, text: "+6" }];
  assert(flowLabel(long, Infinity, plus, 150, MARK_LABEL)?.x === 150, "sticks to the view's edge");
  assert(flowLabel(long, Infinity, plus, 295, MARK_LABEL)?.x === 288, "keeping a bit of its mark under it");
  assert(flowLabel(long, Infinity, plus, 50, MARK_LABEL)?.x === 100, "in view: at its start");
}

{
  // A mark's label: the fullest that fits before the next mark, always with the change's icon.
  const louder = markOf(region(2, 4, 6), 50); // 100–200 px
  const full = markLabel(louder, Infinity, "Muted");
  assert(full?.icon && full.text === `+6${NBSP}dB` && full.x === 100, `gain and unit: ${JSON.stringify(full)}`);
  assert(markLabel(louder, 154, "Muted")?.text === "+6", "50 px of room: the gain alone (40 px)");
  assert(markLabel(louder, 130, "Muted")?.text === null, "26 px: the icon alone (23 px)");
  assert(markLabel(louder, 120, "Muted") === null, "16 px: nothing");
  assert(markLabel(markOf(region(2, 4, -6), 50), Infinity, "Muted")?.text === `${MINUS}6${NBSP}dB`, "quieter, with a real minus");

  const muted = markOf(region(2, 2.2, "muted"), 50); // 100–110 px: the word runs on past it
  assert(markLabel(muted, Infinity, "Muted")?.text === "Muted", "muted says so");
  assert(markLabel(muted, 150, "Silenciado")?.text === null, "a long word falls back to the icon");

  const [gathered] = layoutChangeMarks([region(1, 1.2, 6), region(1.3, 1.4, "muted"), region(1.5, 1.6, -3)], ALL, 50);
  assert(gathered.count === 3 && gathered.level === null, "three changes, one mark");
  assert(markLabel(gathered, Infinity, "Muted")?.text === "3", "a gathered mark counts its changes");

  // Scrolled into a long change, the label stays in view until the change's end pushes it out.
  const long = markOf(region(2, 6, 6), 50); // 100–300 px
  assert(markLabel(long, Infinity, "Muted", 0)?.x === 100, "in view: at the start");
  assert(markLabel(long, Infinity, "Muted", 150)?.x === 150, "scrolled past the start: at the view's edge");
  assert(markLabel(long, Infinity, "Muted", 290)?.x === 288, "held on the change's last 12 px");
  assert(markLabel(long, Infinity, "Muted", 300) === null, "gone once the change is");
  assert(markLabel(long, 340, "Muted", 290)?.text === "+6", "and short again before the next mark");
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
  assert(en(gathered) === "2 volume changes. Press to pick one, or zoom in.", "gathered title");
  const de = volumeTitle(markOf(region(2, 4, 6), 50));
  assert(translate("de", de.key, de.params) === `Lautstärke +6${NBSP}dB`, "translated");
}

// A bleep is a mute with a tone: its own mark and title, never merged with a plain mute.
{
  const bleep: VolumeRegion = { ...region(2, 4, "muted"), bleep: true };
  const mark = markOf(bleep, 50);
  assert(mark.level?.bleep === true && mark.pieces[0].kind === "muted", "kind muted, flagged as a bleep");
  const title = volumeTitle(mark);
  assert(translate("en", title.key) === "Cover these words with a tone. Their time and the video stay.", "a bleep's title");
  assert(markLabel(mark, Infinity, "Bleeped")?.text === "Bleeped", "labelled with the text it's given");
  const side = layoutVolumeMarks([region(1, 2, "muted"), { ...region(2, 3, "muted"), bleep: true }], ALL, 50);
  assert(side.length === 2 && !side[0].level?.bleep && side[1].level?.bleep, "a mute and a bleep side by side stay two marks");
}

console.log("ALL TIMELINE AUDIO MARK TESTS PASSED");
