/**
 * The audio panel's UI decisions (components/audio/audioModel.ts) and the
 * transcript's audio marks (components/audio/wordMarks.ts): number
 * formatting, suggestion copy, what the panel leads with, the meter, the
 * passage and volume rows, when a Listen is over, and which words get marked.
 * Run: bun tests/audio-ui-test.ts
 */
import { DEFAULT_CLEANUP_SETTINGS } from "../lib/audio/cleanupSettings";
import type { LoudnessReadout } from "../lib/audio/derived";
import type { LevelingCurve } from "../lib/audio/envelope";
import type { VolumeRegion } from "../lib/audio/regions";
import { DEFAULT_AUDIO_SETTINGS, type AudioSettings } from "../lib/audio/settings";
import type { AudioSuggestion } from "../lib/audio/suggestions";
import { translate } from "../lib/i18n";
import type { Word } from "../lib/types";
import {
  analysisState,
  audioLead,
  auditionLag,
  auditionVerdict,
  clockTime,
  enhancedLines,
  formatDbAmount,
  formatDbtp,
  formatGain,
  formatLufs,
  meterModel,
  meterPercent,
  METER_MAX_LUFS,
  METER_MIN_LUFS,
  passageRows,
  quoteRange,
  QUOTE_WORDS,
  signedWhole,
  strengthLabel,
  suggestionCopy,
  volumeReading,
  volumeRows,
  type AuditionFrame,
} from "../components/audio/audioModel";
import {
  audioWordClasses,
  audioWordTitle,
  levelMarks,
  levelStep,
  volumeMarks,
} from "../components/audio/wordMarks";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const MINUS = "−";
const NBSP = " ";

/** Words of 0.4 s with 0.1 s gaps, from t = 0; `~` before a word deletes it. */
function words(text: string): Word[] {
  const out: Word[] = [];
  let deleteNext = false;
  for (const tok of text.split(/\s+/).filter(Boolean)) {
    if (tok === "~") {
      deleteNext = true;
      continue;
    }
    const i = out.length;
    out.push({ id: i + 1, text: tok, start: i * 0.5, end: i * 0.5 + 0.4, speaker: 0, deleted: deleteNext });
    deleteNext = false;
  }
  return out;
}

// --- Numbers ----------------------------------------------------------------

assert(signedWhole(-16) === `${MINUS}16`, "real minus sign");
assert(signedWhole(6, true) === "+6", "plus when asked");
assert(signedWhole(6) === "6", "no plus by default");
assert(signedWhole(-0.4) === "0" && signedWhole(-0.4, true) === "0", "never −0");
assert(signedWhole(Number.NaN) === "0", "NaN reads 0");
assert(formatGain(5.6) === `+6${NBSP}dB`, `gain rounds and signs: ${formatGain(5.6)}`);
assert(formatGain(-4.2) === `${MINUS}4${NBSP}dB`, "negative gain");
assert(formatGain(0.2) === `0${NBSP}dB`, "zero gain unsigned");
assert(formatDbAmount(-15.4) === `15${NBSP}dB`, "amount drops the sign");
assert(formatLufs(-31.4) === `${MINUS}31${NBSP}LUFS`, "LUFS");
assert(formatDbtp(-1) === `${MINUS}1${NBSP}dBTP`, "dBTP");
assert(clockTime(6.9) === "0:06", "clock floors to the second");
assert(clockTime(760) === "12:40", "minutes");
assert(clockTime(3723) === "1:02:03", "hours");
assert(clockTime(-3) === "0:00" && clockTime(Number.NaN) === "0:00", "clock clamps");

// --- Suggestions -------------------------------------------------------------

const level: AudioSuggestion = { kind: "level-voice", quietPassages: 3, quietestDb: 9, quietestAt: 12.5, quietestEnd: 16.5 };
const levelCopy = suggestionCopy(level);
assert(levelCopy.body === "audio.suggest.levelMany" && levelCopy.bodyParams.count === 3, "several passages");
assert(
  translate("en", levelCopy.body, levelCopy.bodyParams) === `3 passages are up to 9${NBSP}dB quieter than the rest.`,
  `level copy reads: ${translate("en", levelCopy.body, levelCopy.bodyParams)}`
);
assert(suggestionCopy({ ...level, quietPassages: 1 }).body === "audio.suggest.levelOne", "one passage");
assert(
  levelCopy.listen !== null && levelCopy.listen.start < 12.5 && levelCopy.listen.end > 12.5,
  "listen covers the quietest passage, from just before it"
);
assert(suggestionCopy({ ...level, quietestAt: 0.1 }).listen?.start === 0, "listen never starts before 0");

const podcast: AudioSuggestion = { kind: "loudness-target", target: "podcast", currentLufs: -31.4, changeDb: 15.4 };
const podcastCopy = suggestionCopy(podcast);
assert(
  translate("en", podcastCopy.body, podcastCopy.bodyParams) ===
    `About ${MINUS}31${NBSP}LUFS, 15${NBSP}dB quieter than podcasts.`,
  `podcast copy: ${translate("en", podcastCopy.body, podcastCopy.bodyParams)}`
);
assert(
  translate("en", podcastCopy.action, podcastCopy.actionParams) === `Use ${MINUS}16${NBSP}LUFS`,
  "action names the target"
);
assert(podcastCopy.listen === null, "loudness has nothing to listen to");
const loud = suggestionCopy({ kind: "loudness-target", target: "streaming", currentLufs: -9, changeDb: -5 });
assert(loud.body === "audio.suggest.streamingLouder" && loud.bodyParams.db === `5${NBSP}dB`, "too loud says louder");
// The card agrees with the meter: −40.51 reads −41 in both, not −40 from the 0.1-rounded value.
const live = suggestionCopy({ kind: "loudness-target", target: "streaming", currentLufs: -40.5, changeDb: 26.5 }, -40.51);
assert(live.bodyParams.lufs === formatLufs(-40.51) && live.bodyParams.db === `27${NBSP}dB`, "live estimate quoted");

// --- What the panel leads with ----------------------------------------------

assert(analysisState({ audioAnalysis: {}, status: "ready" }) === "ready", "analysed");
assert(analysisState({ audioAnalysis: null, status: "preparing" }) === "pending", "still extracting");
assert(analysisState({ audioAnalysis: null, status: "ready" }) === "none", "no audio after preparing");

const on: AudioSettings = { leveling: { enabled: true, amount: 0.8 }, loudnessTarget: "podcast", cleanup: DEFAULT_CLEANUP_SETTINGS };
assert(audioLead("pending", [level], on).kind === "pending", "pending first");
assert(audioLead("none", [], DEFAULT_AUDIO_SETTINGS).kind === "none", "no audio");
const suggest = audioLead("ready", [level, podcast], DEFAULT_AUDIO_SETTINGS);
assert(suggest.kind === "suggest" && suggest.suggestions.length === 2, "suggestions lead");
assert(audioLead("ready", [], on).kind === "enhanced", "tools on, nothing to suggest");
assert(audioLead("ready", [], DEFAULT_AUDIO_SETTINGS).kind === "balanced", "nothing on, nothing to fix");

const readout: LoudnessReadout = { currentLufs: -30, targetLufs: -16, changeDb: 14 };
const lines = enhancedLines(on, [{ start: 1, end: 2, gainDb: 5.6 }, { start: 3, end: 4, gainDb: -3 }], readout);
assert(lines.length === 2 && lines[0].key === "audio.enhanced.lifted" && lines[0].params?.db === `+6${NBSP}dB`, "biggest lift quoted");
assert(lines[1].key === "audio.enhanced.target" && lines[1].params?.lufs === `${MINUS}16${NBSP}LUFS`, "target line");
assert(enhancedLines(on, [], { ...readout, targetLufs: null })[0].key === "audio.enhanced.even", "nothing lifted");
assert(enhancedLines(DEFAULT_AUDIO_SETTINGS, [], { ...readout, targetLufs: null }).length === 0, "nothing on");

assert(strengthLabel(0.3) === "audio.strength.gentle", "gentle");
assert(strengthLabel(0.8) === "audio.strength.balanced", "default is balanced");
assert(strengthLabel(1) === "audio.strength.strong", "strong");

// --- Meter -------------------------------------------------------------------

assert(meterPercent(METER_MIN_LUFS - 10) === 0 && meterPercent(METER_MAX_LUFS + 10) === 100, "meter clamps");
assert(Math.abs(meterPercent((METER_MIN_LUFS + METER_MAX_LUFS) / 2) - 50) < 1e-9, "meter is linear");
const meter = meterModel(readout);
assert(meter.now !== null && meter.target !== null && meter.span !== null, "both marks");
assert(Math.abs(meter.span.left - meter.now) < 1e-9 && meter.span.width > 0, "span runs from now up to the target");
assert(meter.ticks.length === 3 && meter.ticks.every((t) => t.at > 0 && t.at < 100), "a tick per target");
assert(meterModel({ currentLufs: null, targetLufs: -16, changeDb: null }).span === null, "no span without a reading");
const louder = meterModel({ currentLufs: -12, targetLufs: -16, changeDb: -4 });
assert(louder.span !== null && Math.abs(louder.span.left - (louder.target ?? -1)) < 1e-9, "span runs down too");

// --- Rows --------------------------------------------------------------------

const ws = words("so what we ~ um did here was simple");
const all = [{ start: 0, end: 100 }];
assert(quoteRange(ws, all, 0, 2) === "so what we", `quote by midpoint, deleted left out: ${quoteRange(ws, all, 0, 2)}`);
assert(quoteRange(ws, all, 1.45, 1.95) === null, "only a deleted word: no quote");
assert(quoteRange(ws, [{ start: 0, end: 1 }], 0, 4) === "so what", "words under a cut are left out");
assert(quoteRange(words("a ... b"), all, 0, 2) === "a b", "hesitation placeholders left out");
const long = words(Array.from({ length: QUOTE_WORDS + 5 }, (_, i) => `w${i}`).join(" "));
const quoted = quoteRange(long, all, 0, 100) ?? "";
assert(quoted.endsWith(" …") && quoted.split(" ").length === QUOTE_WORDS + 1, "long quotes end in an ellipsis");

const passages = [
  { start: 0, end: 0.9, gainDb: 6 },
  { start: 1.4, end: 2.4, gainDb: -3 },
];
const rows = passageRows(passages, ws, [{ start: 0, end: 1.2 }]);
assert(rows.length === 1 && rows[0].gainDb === 6 && rows[0].text === "so what", "fully cut passages dropped");

const regions: VolumeRegion[] = [
  { id: 2, start: 2.4, end: 3.4, gainDb: 0, muted: true },
  { id: 1, start: 0, end: 0.9, gainDb: 6, muted: false },
];
const vrows = volumeRows(regions, ws, all);
assert(vrows.map((r) => r.id).join() === "1,2" && vrows[0].text === "so what", "volume rows in time order");

assert(volumeReading({ gainDb: 0, muted: false, mixed: false }).kind === "original", "original");
assert(volumeReading({ gainDb: 0, muted: true, mixed: false }).kind === "muted", "muted");
assert(volumeReading({ gainDb: 6, muted: false, mixed: true }).kind === "mixed", "mixed wins");
const reading = volumeReading({ gainDb: -6, muted: false, mixed: false });
assert(reading.kind === "gain" && reading.text === `${MINUS}6${NBSP}dB`, "gain");

// --- Listen ------------------------------------------------------------------

const range = { start: 5, end: 8 };
const frame = (f: Partial<AuditionFrame>): AuditionFrame => ({
  prev: 5.5,
  t: 5.517,
  elapsedS: 1 / 60,
  rate: 1,
  paused: false,
  lagS: 0,
  keep: [{ start: 0, end: 20 }],
  ...f,
});
assert(auditionVerdict(range, frame({})) === "playing", "normal playback");
assert(auditionVerdict(range, frame({ prev: null, t: 5 })) === "playing", "first frame");
assert(auditionVerdict(range, frame({ prev: 7.99, t: 8.01 })) === "ended", "reached the end");
assert(auditionVerdict(range, frame({ paused: true })) === "interrupted", "paused elsewhere");
assert(auditionVerdict(range, frame({ t: 2 })) === "interrupted", "seeked back");
assert(auditionVerdict(range, frame({ t: 15 })) === "interrupted", "seeked past the end: not paused");
assert(auditionVerdict(range, frame({ prev: 6, t: 6.04, rate: 2, elapsedS: 0.02 })) === "playing", "fast playback");
assert(auditionVerdict(range, frame({ prev: 6, t: 7, elapsedS: 1 })) === "playing", "a slow frame is no jump");
// The preview skips the cut 6.2–7.5: a jump to the next kept range is playback.
const keep = [
  { start: 0, end: 6.2 },
  { start: 7.5, end: 20 },
];
assert(auditionVerdict(range, frame({ prev: 6.19, t: 7.52, keep })) === "playing", "cut skip is playback");
assert(auditionVerdict(range, frame({ prev: 6.19, t: 9, keep: [{ start: 0, end: 6.2 }, { start: 8.5, end: 20 }] })) === "ended", "cut skip past the end ends it");
assert(auditionVerdict(range, frame({ prev: 5.6, t: 10, keep })) === "interrupted", "a click into the next range is a seek");
assert(
  auditionVerdict({ start: 0.5, end: 4 }, frame({ prev: 0.5, t: 1.02, keep: [{ start: 1, end: 9 }] })) === "playing",
  "skipping a cut at the very start"
);

// Slow frames (3–10 fps on a busy main thread) and a clock that stalls after a
// seek, then catches up. `listen` threads frames the way useAudition does:
// rows are [wall ms since the click, media time], the first frame measures
// from the click, and it returns each frame's verdict up to the first that
// isn't "playing".
function listen(r: { start: number; end: number }, rows: [number, number][], keep = [{ start: 0, end: 60 }]) {
  const out: string[] = [];
  let prev: number | null = null;
  let prevAt = 0;
  let lagS = 0;
  for (const [at, t] of rows) {
    const f: AuditionFrame = { prev, t, elapsedS: (at - prevAt) / 1000, rate: 1, paused: false, lagS, keep };
    const v = auditionVerdict(r, f);
    out.push(v);
    if (v !== "playing") break;
    [prev, prevAt, lagS] = [t, at, auditionLag(r, f)];
  }
  return out.join();
}
/** 60 fps frames from `fromMs` to `toMs`, the clock at `t(ms)`. */
const frames = (fromMs: number, toMs: number, t: (ms: number) => number): [number, number][] =>
  Array.from({ length: Math.floor((toMs - fromMs) / (1000 / 60)) + 1 }, (_, i) => fromMs + i * (1000 / 60)).map((ms) => [ms, t(ms)]);

const listened = { start: 14.62, end: 16.38 };
// Measured, clean-up off: playing, but the clock hadn't left the seek target after 676 ms.
assert(listen(listened, [[349, 14.62], [676, 14.62]]) === "playing,playing", "a clock still at the seek target is a stall");
assert(
  listen(listened, [[349, 14.62], [676, 14.62], [1003, 15.623], [1330, 15.95], [1660, 16.28], [1990, 16.61]]) ===
    "playing,playing,playing,playing,playing,ended",
  "…and once it catches up, the audition still ends"
);
assert(
  listen(listened, [[349, 14.62], [676, 14.62], [1003, 14.947], [1330, 15.274], [2600, 16.544]]) ===
    "playing,playing,playing,playing,ended",
  "…or if it starts from where it stalled instead"
);
// Measured, clean-up on: stalled at the seek target, then caught up +0.875 s in 282 ms.
assert(
  listen(listened, [[317, 14.62], [595, 14.62], [877, 15.495], [1160, 15.778], [1500, 16.118], [1800, 16.418]]) ===
    "playing,playing,playing,playing,playing,ended",
  "catching up to where the clock would be is playback"
);
/** Plays on to the end, never misread as a seek. */
const playsThrough = (verdicts: string) => verdicts.endsWith(",ended") && !verdicts.includes("interrupted");
assert(
  playsThrough(listen(range, [...frames(16, 1200, () => 5), ...frames(1216, 3200, (ms) => 5 + ms / 1000)])),
  "a long stall right after the start, at 60 fps, then the catch-up"
);
assert(
  playsThrough(
    listen(range, [
      ...frames(16, 1000, (ms) => 5 + ms / 1000),
      ...frames(1016, 1600, () => 6),
      ...frames(1616, 3200, (ms) => 5 + ms / 1000),
    ])
  ),
  "a stall midway, then the catch-up"
);
assert(Math.abs(auditionLag(range, frame({ prev: 6, t: 6, elapsedS: 0.3, lagS: 0.2 })) - 0.5) < 1e-9, "a stall adds to the lag");
assert(Math.abs(auditionLag(range, frame({ prev: 6, t: 6.4, elapsedS: 0.3, lagS: 0.3 })) - 0.2) < 1e-9, "a catch-up spends it");
assert(auditionLag(range, frame({ prev: 6, t: 7, elapsedS: 0.3 })) === 0, "never negative");
assert(auditionVerdict(range, frame({ prev: 6, t: 6, elapsedS: 2 })) === "playing", "a clock that doesn't move is no seek");

// Real seeks still interrupt on slow frames and during a stall.
assert(auditionVerdict(range, frame({ prev: 6, t: 7.5, elapsedS: 0.5 })) === "interrupted", "forward seek in a slow frame");
assert(auditionVerdict(range, frame({ prev: 6, t: 5.4, elapsedS: 0.5 })) === "interrupted", "backward seek in a slow frame");
assert(auditionVerdict(range, frame({ prev: 6, t: 5.5, elapsedS: 0.3, lagS: 0.6 })) === "interrupted", "backward seek during a stall");
assert(
  auditionVerdict(range, frame({ prev: 6, t: 7.5, elapsedS: 0.3, lagS: 0.6 })) === "interrupted",
  "forward seek past where the stalled clock could have got to"
);
assert(
  auditionVerdict(range, frame({ prev: 6, t: 9, elapsedS: 0.3, lagS: 0.6 })) === "interrupted",
  "seek past the end during a stall: not paused"
);
assert(auditionVerdict(range, frame({ prev: null, t: 7, elapsedS: 0.35 })) === "interrupted", "seek before the first frame");
assert(auditionVerdict(range, frame({ prev: null, t: 2, elapsedS: 0.35 })) === "interrupted", "seek back before the first frame");
assert(listen(listened, [[349, 14.62], [676, 14.62], [1003, 16]]) === "playing,playing,interrupted", "a seek after the measured stall");

// Cut skips on slow frames, and a catch-up that runs into a cut.
assert(auditionVerdict(range, frame({ prev: 5.87, t: 7.501, elapsedS: 0.35, keep })) === "playing", "cut skip after a slow frame");
const catchUpIntoCut = frame({ prev: 5, t: 7.501, elapsedS: 0.3, lagS: 0.9, keep: [{ start: 0, end: 6 }, { start: 7.5, end: 20 }] });
assert(auditionVerdict(range, catchUpIntoCut) === "playing", "a catch-up into a cut the preview then skips");
assert(auditionLag(range, catchUpIntoCut) === 0, "…spends the lag");
assert(auditionVerdict(range, frame({ prev: 5.6, t: 7.5, keep })) === "interrupted", "a click on the first word after a cut is a seek");

// --- Transcript marks ---------------------------------------------------------

assert(levelStep(1.9) === 0 && Object.is(levelStep(-1.9), 0), "under 2 dB: no mark, never −0");
assert(levelStep(3) === 1 && levelStep(6) === 2 && levelStep(12) === 3, "lift steps");
assert(levelStep(-3) === -1 && levelStep(-9) === -3, "lower steps");

const mw = words("one two three four five six");
const marks = volumeMarks(mw, [
  { id: 1, start: 0.45, end: 1.5, gainDb: 6, muted: false },
  { id: 2, start: 1.5, end: 2.0, gainDb: 0, muted: true },
]);
assert(marks.volume.get(2) === 6 && marks.volume.get(3) === 6 && !marks.volume.has(1), "words by midpoint");
assert(marks.volume.get(4) === "muted" && !marks.volume.has(5), "muted region");
assert(marks.runEnds.has(3) && marks.runEnds.has(4) && !marks.runEnds.has(2), "runs end where the volume changes");
assert(volumeMarks(mw, []).volume.size === 0, "no regions, no marks");

const curve: LevelingCurve = { gainsDb: new Float32Array(300).fill(0), hopS: 0.01 };
curve.gainsDb.fill(7, 0, 50); // word 1 lifted by 7 dB
curve.gainsDb.fill(-3, 100, 150); // word 3 lowered by 3 dB
curve.gainsDb.fill(9, 150, 200); // word 4 lifted, but muted
const levels = levelMarks(mw, curve, marks.volume);
assert(levels.get(1) === 2 && levels.get(3) === -1 && !levels.has(2), "leveling steps per word");
assert(!levels.has(4), "muted words aren't washed");
assert(levelMarks(mw, null, marks.volume).size === 0, "no leveling, no marks");

const plain = audioWordClasses(undefined, undefined, false, false);
assert(plain.span === "" && plain.text === "", "unmarked words get nothing");
const louderMid = audioWordClasses(6, 2, false, false);
assert(louderMid.span.includes("decoration-indigo") && louderMid.span.includes("bg-sky") && louderMid.text === "", "mid-run: span underlined");
const louderEnd = audioWordClasses(6, undefined, true, false);
assert(louderEnd.text.includes("underline") && !louderEnd.span.includes("underline"), "run end underlines its text");
assert(audioWordClasses(-6, undefined, false, false).span.includes("decoration-dashed"), "quieter is dashed");
assert(audioWordClasses("muted", undefined, false, false).span.includes("opacity-50"), "muted fades");
assert(!audioWordClasses(undefined, 3, false, true).span.includes("bg-"), "the playhead word keeps its own background");

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);
assert(audioWordTitle(t, undefined, undefined) === undefined, "no title without a mark");
assert(audioWordTitle(t, 6, 2) === `Volume +6${NBSP}dB · Leveling lifts this`, `title: ${audioWordTitle(t, 6, 2)}`);
assert(audioWordTitle(t, "muted", undefined)?.startsWith("Muted") === true, "muted title");

console.log("ALL AUDIO UI TESTS PASSED");
