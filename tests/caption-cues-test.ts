/**
 * Burned-in caption layout: the shared cue builder (lib/captionCues.ts), the
 * mapping of words across cuts, and how a transcript becomes a caption track
 * (lib/captionTrack.ts) — grouped and timed on the edited timeline, a copy of
 * a section captioned again where it plays, speed followed — and how an
 * export times each cue by the frames of its render (lib/captionFrames.ts).
 * Also the style model's validation and metrics.
 */
import { buildCues, splitCueLines, wrapCueLines, type CueLayout } from "../lib/captionCues";
import {
  buildCaptionTrack,
  captionBurnIn,
  captionCueLayout,
  captionWords,
  editedClock,
} from "../lib/captionTrack";
import {
  CAPTION_PRESETS,
  CAPTION_PRESET_IDS,
  captionHasBox,
  captionMetrics,
  captionPresetModified,
  captionShadow,
  DEFAULT_CAPTION_SETTINGS,
  normalizeCaptionSettings,
  parseCaptionStyle,
  type CaptionStyle,
} from "../lib/captionStyle";
import { captionMoments, frameClockTrack } from "../lib/captionFrames";
import { getCutRanges, getKeepRanges, originalToEdited } from "../lib/edits";
import { selectFrameEdited } from "../lib/editPlan";
import { serializeTranscript } from "../lib/serializeTranscript";
import { assignReaders } from "../lib/exportReaders";
import { frameGrid } from "../lib/frameGrid";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { editSequence, exportRanges } from "../lib/sequence";
import { NORMAL_SPEED, rateMap } from "../lib/speed";
import type { Word } from "../lib/types";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function eq(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  actual   ${a}`);
}

function near(actual: number, expected: number, message: string, eps = 1e-6) {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${message}: expected ${expected}, got ${actual}`);
  }
}

let nextId = 0;
function word(text: string, start: number, end: number, extra: Partial<Word> = {}): Word {
  return { id: nextId++, text, start, end, speaker: 0, deleted: false, ...extra };
}

/** Evenly spoken words, `step` apart, each `len` long. */
function sentence(text: string, start: number, step = 0.4, len = 0.3): Word[] {
  return text.split(" ").map((t, i) => word(t, start + i * step, start + i * step + len));
}

const LANDSCAPE = { width: 1920, height: 1080 };
const PORTRAIT = { width: 1080, height: 1920 };
const classic = CAPTION_PRESETS.classic;

function cueLayoutTests() {
  // A one-line budget is a hard budget: no cue wraps past it.
  const layout: CueLayout = { lineChars: 20, maxLines: 1, maxDuration: 10, gap: 0.75 };
  const words = sentence(
    "so today we are going to talk about the new caption exporter and why it matters now.",
    0
  );
  const cues = buildCues(words, layout);
  assert(cues.length > 1, "long text splits into several one-line cues");
  for (const cue of cues) {
    eq(wrapCueLines(cue.text, 20).length, 1, `"${cue.text}" fits one 20-char line`);
    eq(cue.words.map((w) => w.text).join(" "), cue.text, "cue keeps its words");
  }
  eq(
    cues.flatMap((c) => c.words.map((w) => w.id)),
    words.map((w) => w.id),
    "every word lands in exactly one cue, in order"
  );

  // Sentence ends and pauses split; speaker changes split.
  const mixed = [
    ...sentence("Hello there.", 0),
    ...sentence("How are", 1),
    word("you", 3.5, 3.8),
    word("fine", 3.9, 4.2, { speaker: 1 }),
  ];
  eq(
    buildCues(mixed, { lineChars: 42, maxLines: 2, maxDuration: 5, gap: 0.75 }).map(
      (c) => c.text
    ),
    ["Hello there.", "How are", "you", "fine"],
    "sentence end, pause and speaker change each start a cue"
  );

  // Balanced lines: no stub on the last line.
  const lines = splitCueLines(
    "the quick brown fox jumps over".split(" ").map((text) => ({ text })),
    25
  );
  eq(
    lines.map((l) => l.map((w) => w.text).join(" ")),
    ["the quick brown", "fox jumps over"],
    "lines are balanced"
  );
  eq(
    splitCueLines([{ text: "short" }], 10).map((l) => l.length),
    [1],
    "a single word is one line"
  );
  eq(
    splitCueLines([{ text: "unbreakablylongword" }, { text: "x" }], 8).map((l) => l.length),
    [1, 1],
    "an over-long word gets its own line"
  );
  console.log("cue layout: ok");
}

function timeMappingTests() {
  // editedClock agrees with lib/edits originalToEdited everywhere.
  let seed = 3;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let trial = 0; trial < 50; trial++) {
    const cuts = [];
    let t = rnd() * 2;
    for (let i = 0; i < 30; i++) {
      const len = 0.05 + rnd() * 2;
      cuts.push({ start: t, end: t + len });
      t += len + 0.01 + rnd() * 3;
    }
    const clock = editedClock(cuts);
    for (let i = 0; i < 200; i++) {
      const x = rnd() * (t + 2);
      near(clock.toEdited(x), originalToEdited(x, cuts), `toEdited(${x})`, 1e-9);
      eq(clock.inCut(x), cuts.some((c) => x >= c.start && x < c.end), `inCut(${x})`);
    }
  }

  // Which words caption, and their edited times.
  const words = [
    word("keep", 0, 0.5),
    word("gone", 0.6, 1.0, { deleted: true }),
    word("...", 1.1, 1.6),
    word("after", 2.0, 2.4),
    word("bladed", 3.0, 3.4), // midpoint inside a manual cut → dropped
    word("half", 3.9, 4.5), // midpoint 4.2 outside the cut ending at 4.0 → kept
    word("   ", 5, 5.2), // empty text
  ];
  const cuts = getCutRanges(words, 10, [{ id: 1, start: 2.9, end: 4.0 }]);
  const cw = captionWords(words, cuts);
  eq(
    cw.map((w) => w.text),
    ["keep", "after", "half"],
    "deleted, placeholder, cut-out and empty words are excluded"
  );
  for (const w of cw) {
    near(w.start, originalToEdited(w.source.start, cuts), `${w.text} start maps through cuts`);
    near(w.end, originalToEdited(w.source.end, cuts), `${w.text} end maps through cuts`);
  }
  eq(captionWords(words, cuts, { uppercase: true })[0].text, "KEEP", "uppercase");
  console.log("time mapping: ok");
}

function trackTests() {
  // A long pause that was cut away doesn't split the caption; one that's
  // kept does. Grouping runs on the edited timeline…
  const words = [
    ...sentence("we cut the", 0), // 0.0 … 1.1
    ...sentence("pause here", 4), // 4.0 … 4.7 — a 2.9 s pause before it
  ];
  const pause = { start: 1.15, end: 3.95 };
  const cutTrack = buildCaptionTrack(words, [pause], classic, LANDSCAPE);
  eq(cutTrack.cues.length, 1, "a cut-out pause doesn't split the caption");
  const keptTrack = buildCaptionTrack(words, [], classic, LANDSCAPE);
  eq(keptTrack.cues.length, 2, "a kept pause splits the caption");

  // …and so are the times: the cut closes up.
  const cue = cutTrack.cues[0];
  eq(cue.start, 0, "cue starts at its first word");
  const flat = cue.lines.flat();
  eq(flat.map((w) => w.text), ["we", "cut", "the", "pause", "here"], "words in order");
  flat.forEach((w, i) => near(w.start, originalToEdited(words[i].start, [pause]), `${w.text} at its edited time`));
  assert(cue.end >= originalToEdited(words[words.length - 1].end, [pause]), "cue lasts through its last word");

  // An export burns it onto the frames of its render (lib/captionFrames.ts), timed by frame (frame k at k cs):
  // the cue on every frame across the cut, each word lit from the first frame whose picture has reached it.
  const keeps = getKeepRanges([pause], 5);
  const ranges = exportRanges(editSequence(keeps, [], NORMAL_SPEED));
  const grid = frameGrid(ranges, { num: 30, den: 1 }, { duration: 5 });
  const onFrames = frameClockTrack(cutTrack, ranges, grid);
  eq(onFrames.cues.length, 1, "one cue across the cut, never split by it");
  const frameOf = (t: number) => Math.round(t * 100);
  eq([frameOf(onFrames.cues[0].start), grid.segments[1].frame], [0, 35], "from the first frame; the second range starts on frame 35");
  const moment = captionMoments(grid, ranges);
  onFrames.cues[0].lines.flat().forEach((w, i) => {
    const k = frameOf(w.start);
    const t = cue.lines.flat()[i].start;
    assert(k === 0 || (moment(k) >= t && moment(k - 1) < t), `"${w.text}" lights on frame ${k}, the first whose picture reaches it`);
  });
  // "pause" (source 4.0) after the cut-in (3.95): frame 35's middle shows 3.983, frame 36's 4.017.
  eq(frameOf(onFrames.cues[0].lines.flat()[3].start), 36, '"pause" lights on frame 36');

  // Kept pause: the first cue lingers a little, then clears before the next.
  const [a, b] = keptTrack.cues;
  assert(a.end > words[2].end && a.end <= words[2].end + 0.4 + 1e-9, "lingers ≤ 0.4 s");
  assert(a.end <= b.start, "cues don't overlap");

  // A short pause holds the caption until the next one, without a blank frame.
  const held = buildCaptionTrack(
    [...sentence("First sentence here.", 0), ...sentence("Second one.", 1.5)],
    [],
    classic,
    LANDSCAPE
  );
  eq(held.cues.length, 2, "sentence split");
  eq(held.cues[0].end, held.cues[1].start, "held through a short pause");

  // Sorted, non-overlapping, word times inside their cue — over a big random edit.
  let seed = 11;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const many: Word[] = [];
  let t = 0;
  const vocab = ["alpha", "beta.", "gamma", "delta", "...", "epsilon,", "zeta?", "eta"];
  for (let i = 0; i < 2000; i++) {
    const d = 0.1 + rnd() * 0.5;
    many.push(
      word(vocab[Math.floor(rnd() * vocab.length)], t, t + d, {
        deleted: rnd() < 0.1,
        speaker: rnd() < 0.03 ? 1 : 0,
      })
    );
    t += d + rnd() * (rnd() < 0.1 ? 2 : 0.2);
  }
  const manual = Array.from({ length: 40 }, (_, i) => ({ id: i, start: i * 20 + 3, end: i * 20 + 4.5 }));
  const manyCuts = getCutRanges(many, t, manual);
  for (const style of CAPTION_PRESET_IDS.map((id) => CAPTION_PRESETS[id])) {
    for (const frame of [LANDSCAPE, PORTRAIT]) {
      const track = buildCaptionTrack(many, manyCuts, style, frame);
      const { lineChars } = captionCueLayout(style, frame);
      let prevEnd = 0;
      for (const c of track.cues) {
        assert(c.start >= prevEnd - 1e-9, "sorted and non-overlapping");
        assert(c.end > c.start, "positive duration");
        prevEnd = c.end;
        assert(c.lines.length >= 1 && c.lines.length <= style.lines, "within the line budget");
        for (const line of c.lines) {
          const text = line.map((w) => w.text).join(" ");
          assert(text.length <= lineChars || line.length === 1, `"${text}" fits ${lineChars}`);
        }
        let prevWord = c.start;
        for (const w of c.lines.flat()) {
          assert(w.start >= c.start && w.start <= c.end, "word inside its cue");
          assert(w.start >= prevWord - 1e-9, "word times ascend");
          prevWord = w.start;
          assert(!w.text.includes("..."), "no disfluency placeholders");
        }
      }
      const shown = track.cues.flatMap((c) => c.lines.flat()).length;
      eq(shown, captionWords(many, manyCuts).length, "every captioned word appears once");
    }
  }

  // Aspect ratio: a vertical video gets shorter lines than a landscape one.
  const land = captionCueLayout(classic, LANDSCAPE).lineChars;
  const port = captionCueLayout(classic, PORTRAIT).lineChars;
  assert(port < land, `portrait lines (${port}) shorter than landscape (${land})`);
  assert(land <= 42 && port >= 8, "line length clamped");
  assert(
    captionCueLayout(CAPTION_PRESETS.karaoke, LANDSCAPE).lineChars <= 22,
    "one-line styles show a short phrase at a time"
  );

  // Nothing to burn in.
  eq(captionBurnIn([], [], classic, LANDSCAPE), null, "no words → null");
  eq(captionBurnIn(words, [], classic, { width: 0, height: 0 }), null, "unknown frame → null");
  assert(captionBurnIn(words, [], classic, LANDSCAPE), "words → burn-in");
  console.log("caption track: ok");
}

function styleTests() {
  for (const id of CAPTION_PRESET_IDS) {
    eq(parseCaptionStyle(CAPTION_PRESETS[id]), CAPTION_PRESETS[id], `preset ${id} is valid`);
  }
  const bad: Array<[string, Partial<Record<keyof CaptionStyle, unknown>>]> = [
    ["font", { font: "comic-sans" }],
    ["size", { size: 99 }],
    ["size NaN", { size: Number.NaN }],
    ["color", { color: "red" }],
    ["color injection", { color: "#ffffff}{\\b1" }],
    ["outline", { outlineWidth: -1 }],
    ["opacity", { boxOpacity: 2 }],
    ["shadow", { shadow: 1.5 }],
    ["on/off shadow", { shadow: true }],
    ["position", { position: "left" }],
    ["lines", { lines: 3 }],
    ["highlight", { highlight: "glow" }],
    ["uppercase", { uppercase: "yes" }],
  ];
  for (const [label, patch] of bad) {
    eq(parseCaptionStyle({ ...classic, ...patch }), null, `rejects bad ${label}`);
  }
  eq(parseCaptionStyle(null), null, "rejects null");

  // Saved projects: missing → defaults; partial / invalid fields fall back field by field.
  eq(normalizeCaptionSettings(undefined), DEFAULT_CAPTION_SETTINGS, "older saves get defaults");
  const restored = normalizeCaptionSettings({
    enabled: true,
    preset: "karaoke",
    style: { size: 12, color: "nope", font: "inter", extra: 1 },
  });
  eq(restored.enabled, true, "enabled restored");
  eq(restored.preset, "karaoke", "preset restored");
  eq(restored.style.size, 12, "valid field kept");
  eq(restored.style.font, "inter", "valid font kept");
  eq(restored.style.color, CAPTION_PRESETS.karaoke.color, "invalid field from preset");
  assert(!("extra" in restored.style), "unknown fields dropped");
  eq(normalizeCaptionSettings({ preset: "nope" }).preset, "classic", "unknown preset → default");
  // Earlier builds saved an on/off shadow and a box switch beside its opacity.
  const legacy = normalizeCaptionSettings({
    enabled: true,
    preset: "classic",
    style: { ...classic, shadow: true, box: false, boxOpacity: 0.75 },
  });
  eq(legacy.style.shadow, 0.6, "an old shadow switch reads as a medium shadow");
  eq(legacy.style.boxOpacity, 0, "a switched-off box reads as no background");
  assert(!("box" in legacy.style), "the old box switch isn't kept");
  const legacyBox = normalizeCaptionSettings({
    preset: "boxed",
    style: { ...CAPTION_PRESETS.boxed, shadow: false, box: true, boxOpacity: 0.75 },
  });
  eq(legacyBox.style.boxOpacity, 0.75, "a switched-on box keeps its opacity");
  eq(legacyBox.style.shadow, 0, "a switched-off shadow reads as none");
  assert(captionPresetModified(restored), "tweaked style reads as modified");
  assert(
    !captionPresetModified({ enabled: true, preset: "boxed", style: CAPTION_PRESETS.boxed }),
    "untouched preset isn't modified"
  );

  // Metrics follow the short side, so a portrait 1080×1920 frame gets the
  // same type size as a landscape 1920×1080 one.
  const l = captionMetrics(classic, LANDSCAPE);
  const p = captionMetrics(classic, PORTRAIT);
  near(l.emPx, (1080 * classic.size) / 100, "em is size% of the short side");
  near(p.emPx, l.emPx, "same em portrait / landscape");
  assert(p.marginYPx > l.marginYPx, "portrait keeps captions higher above the bottom");
  near(l.assFontSize * 2048 / (1984 + 494), l.emPx, "libass size converts to the same em");
  const boxed = captionMetrics({ ...CAPTION_PRESETS.boxed, outlineWidth: 6 }, LANDSCAPE);
  near(boxed.outlinePx, boxed.emPx * 0.06, "an outline and a background can be combined");
  assert(boxed.boxPadXPx > boxed.boxPadYPx && boxed.boxPadYPx > 0, "box padding, wider at the sides");
  assert(boxed.boxRadiusPx > 0 && boxed.boxPaddingPx > 0, "rounded corners; padding for libass's box");
  assert(captionHasBox(CAPTION_PRESETS.boxed) && !captionHasBox(classic), "a background is any opacity");
  eq(captionShadow(0, 50), null, "no shadow at 0");
  const soft = captionShadow(0.2, 50)!;
  const strong = captionShadow(1, 50)!;
  assert(strong.opacity > soft.opacity, "a stronger shadow is darker…");
  assert(strong.blurSigmaPx > soft.blurSigmaPx && strong.offsetYPx > soft.offsetYPx, "…softer and deeper");
  near(captionShadow(1, 100)!.blurSigmaPx, 2 * strong.blurSigmaPx, "in proportion to the type");
  eq(l.shadow, captionShadow(classic.shadow, l.emPx), "metrics carry the style's shadow");
  console.log("caption style: ok");
}

cueLayoutTests();
timeMappingTests();
trackTests();

function copyAndSpeedTests() {
  // "one two three" duplicated right after itself: captioned twice, the copy where it plays.
  const words = sentence("one two three", 1); // 1.0 … 2.1
  const copy = copyInsertion(1, 2.1, { start: 1, end: 2.1 });
  const placed = placeInsertions([copy], [], 4);
  const said = captionWords(words, [], { pauses: placed });
  eq(said.map((w) => w.text), ["one", "two", "three", "one", "two", "three"], "the copy's words again, in heard order");
  eq(said.map((w) => w.insertion), [null, null, null, 1, 1, 1], "the copy's words are its own");
  near(said[3].start, 2.1, "the copy starts where it's inserted");
  near(said[5].end, 2.1 + 1.1, "and lasts the section's length");

  // At 2× the section takes half the time, its words too.
  const fast = rateMap([{ id: 1, start: 1, end: 2.1, rate: 2 }]);
  const quick = captionWords(words, [], { rates: fast });
  near(quick[1].start, 1 + 0.4 / 2, "a word inside a 2× stretch comes twice as soon");
  near(quick[2].end, 1 + 1.1 / 2, "and the stretch ends in half the time");

  // The export: three ranges in play order, the copy on a reader of its own,
  // each reader's captions on its own clock.
  const track = buildCaptionTrack(words, [], classic, LANDSCAPE, placed);
  const keeps = getKeepRanges([], 4);
  const ranges = exportRanges(editSequence(keeps, placed, NORMAL_SPEED));
  eq(ranges.map((r) => [r.start, r.end]), [[0, 2.1], [1, 2.1], [2.1, 4]], "media, its copy, the rest");
  const plan = assignReaders(ranges);
  eq(plan.of, [0, 1, 0], "the copy reads the source again; the rest goes on from where the first reader is");
  // Continuous speech: one cue of all six words, on the frames of the source and of its copy alike.
  eq(track.cues.length, 1, "one cue across the source and its copy");
  near(plan.readers[1].seek, 0.5, "the second reader opens half a second ahead of the copy (its decoder run in)");
  const grid = frameGrid(ranges, { num: 30, den: 1 }, { duration: 4 });
  const [onFrames] = frameClockTrack(track, ranges, grid).cues;
  const frameOf = (t: number) => Math.round(t * 100);
  eq(grid.segments[1].frame, 63, "the copy starts on frame 63 (2.1 s)");
  // The cue from "one" (1.0 s: frame 30's middle is the first past it) to its end.
  eq(frameOf(onFrames.start), 30, "from the frame that first shows the source's first word");
  const lit = onFrames.lines.flat().map((w) => frameOf(w.start));
  // In the copy, "one" lights on its first frame and "two" (0.4 s in, edited 2.5 s) on frame 75 (middle 2.517 s).
  eq([lit[3], lit[4]], [63, 75], "the copy's words light on its own frames");
  eq(lit.slice(0, 3), [30, 42, 54], "the source's own, on theirs (1.0, 1.4, 1.8 s)");
  console.log("copies and speed: ok");
}
copyAndSpeedTests();

function cutEdgeTests() {
  // "Remove silences" cuts [1.4, 3.0] from inside "hello"'s tail, taking in a
  // pause (2.0) and a copy (2.5) that now play at the junction. The word is
  // kept (its midpoint is outside the cut) and heard up to 1.4: it ends ahead
  // of them, as one ending on their point would — not after them.
  const words = [word("hello", 1.0, 1.5), word("world", 3.2, 3.6)];
  const cuts = [{ start: 1.4, end: 3.0 }];
  const pauses = placeInsertions(
    [
      { id: 1, at: 2.0, duration: 1, fill: { kind: "pause" } },
      copyInsertion(2, 2.5, { start: 3.2, end: 3.6 }),
    ],
    cuts,
    5
  );
  const said = captionWords(words, cuts, { pauses });
  eq(said.map((w) => w.text), ["hello", "world", "world"], "the word, then the copy's");
  near(said[0].end, 1.4, "the trimmed word ends at the junction, ahead of the pause and the copy");
  near(said[1].start, 2.4, "the copy plays after the pause");
  near(said[2].start, 1.6 + 1 + 0.4, "the word in its own place after both (3.2 less the 1.6 s cut)");
  const srt = serializeTranscript(words, "srt", { cuts, pauses, speakerLabels: false });
  assert(srt.includes("00:00:01,000 --> 00:00:01,400"), `the subtitle for "hello" ends before the pause:\n${srt}`);
  console.log("cut edges: ok");
}
cutEdgeTests();

function heldFrameTests() {
  // Two pauses at one point after "one" (0.5–0.8; "two" at 2.0), and two opening the edit.
  const words = [word("one", 0.5, 0.8), word("two", 2.0, 2.3)];
  const pause = (id: number, at: number, duration: number) => ({ id, at, duration, fill: { kind: "pause" as const } });
  const state = {
    words,
    manualCuts: [],
    duration: 4,
    speedRegions: [],
    insertions: [pause(1, 0, 0.5), pause(2, 0, 0.5), pause(3, 1.0, 1), pause(4, 1.0, 1)],
  };
  const at = (id: number, offset: number) => selectFrameEdited({ ...state, currentTime: id <= 2 ? 0 : 1.0, insertPlayhead: { id, offset } });
  // The frame held through both is the one before the run: 1.0 s of media after the 1 s lead, less a hair.
  near(at(3, 0.5), 1.0 + 1.0 - 1e-3, "the first pause shows the frame before it");
  near(at(4, 0.5), 1.0 + 1.0 - 1e-3, "and so does the second, not a moment inside the first");
  // Opening the edit, both hold the first frame, which plays after the two of them.
  near(at(1, 0.2), 1.0, "a pause opening the edit shows the first frame");
  near(at(2, 0.2), 1.0, "as does the one after it");
  console.log("held frames: ok");
}
heldFrameTests();
styleTests();
console.log("ALL CAPTION CUE TESTS PASSED");
