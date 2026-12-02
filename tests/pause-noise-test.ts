/**
 * The background measured in the transcript's pauses (lib/audio/pauseNoise.ts):
 * which pause the denoiser learns from and room tone loops, the noise floor the
 * audio check reports, and recordings it must not be fooled by — a breath in
 * the only long pause, digital silence, speech with no pauses at all.
 */
import {
  DIGITAL_SILENCE_DB,
  measurePauseNoise,
  MEDIA_EDGE_MARGIN_S,
  pauseWindows,
  WORD_MARGIN_S,
  type PowerCurve,
  type Span,
} from "../lib/audio/pauseNoise";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function near(actual: number | null | undefined, expected: number, eps: number, message: string) {
  if (actual == null || Math.abs(actual - expected) > eps) {
    throw new Error(`${message}: expected ${expected} ± ${eps}, got ${actual}`);
  }
}

const HOP = 0.01;

/** A power curve at `levelDb` (dBFS), with `spans` at their own levels. */
function curve(duration: number, levelDb: number, spans: Array<Span & { db: number }>): PowerCurve {
  const power = new Float32Array(Math.round(duration / HOP));
  const ms = (db: number) => Math.pow(10, db / 10);
  // A little deterministic flutter, as real noise has.
  for (let i = 0; i < power.length; i++) power[i] = ms(levelDb + ((i * 7919) % 11) / 10 - 0.5);
  for (const s of spans) {
    for (let i = Math.floor(s.start / HOP); i < Math.min(power.length, Math.ceil(s.end / HOP)); i++) {
      power[i] = ms(s.db);
    }
  }
  return { power, hopS: HOP };
}

const words: Span[] = [
  { start: 1.0, end: 7.0 },
  { start: 8.5, end: 14.5 },
  { start: 16.5, end: 24.5 },
];
const speech = words.map((w) => ({ ...w, db: -26 }));

{
  // Pause windows: inset from words, and further from the media's ends.
  const windows = pauseWindows(words, 25.5);
  assert(windows.length === 4, `four pauses, got ${windows.length}`);
  near(windows[0].start, MEDIA_EDGE_MARGIN_S, 1e-9, "lead-in starts clear of the media start");
  near(windows[0].end, 1.0 - WORD_MARGIN_S, 1e-9, "lead-in ends clear of the first word");
  near(windows[3].end, 25.5 - MEDIA_EDGE_MARGIN_S, 1e-9, "tail stops clear of the media end");
  // Overlapping words (two speakers) merge; a gap too short to sample is skipped.
  const overlapping = pauseWindows([{ start: 1, end: 2 }, { start: 1.5, end: 3 }, { start: 3.3, end: 4 }], 4);
  assert(overlapping.length === 1 && overlapping[0].end < 1, "only the lead-in is long enough");
  console.log("pause windows: ok");
}

{
  // Steady background: the sample is a long steady pause, and the floor and
  // speech level are what the curve holds.
  const r = measurePauseNoise(words, 25.5, curve(25.5, -45, speech));
  assert(r.sample, "a sample is found");
  assert(r.sample.end - r.sample.start >= 1.2, `sample is long: ${JSON.stringify(r.sample)}`);
  assert(
    words.every((w) => r.sample!.end <= w.start - WORD_MARGIN_S + 1e-9 || r.sample!.start >= w.end + WORD_MARGIN_S - 1e-9),
    "sample stays clear of every word"
  );
  near(r.noiseFloorDb, -45, 0.6, "noise floor");
  near(r.speechLevelDb, -26, 0.1, "speech level");
  assert(!r.digitalSilence, "not digital silence");
  console.log(`steady background: ok (${JSON.stringify(r.sample)})`);
}

{
  // A breath fills the middle of the longest pause: the sample comes from a
  // steady stretch instead.
  const breathy = curve(25.5, -45, [...speech, { start: 15.2, end: 15.6, db: -32 }]);
  const r = measurePauseNoise(words, 25.5, breathy);
  assert(r.sample, "still finds a sample");
  assert(r.sample.end <= 15.2 || r.sample.start >= 15.6, `sample avoids the breath: ${JSON.stringify(r.sample)}`);
  near(r.sample.levelDb, -45, 0.6, "sample level is the background's");
  console.log("avoids a breath: ok");
}

{
  // Gated or edited recording: digital silence in every pause.
  const r = measurePauseNoise(words, 25.5, curve(25.5, DIGITAL_SILENCE_DB - 40, speech));
  assert(r.sample === null && r.noiseFloorDb === null, "nothing to learn from");
  assert(r.digitalSilence, "reported as digital silence");
  console.log("digital silence: ok");
}

{
  // No transcript, or speech without a usable pause.
  const none = measurePauseNoise([], 10, curve(10, -45, []));
  assert(none.sample === null && none.speechLevelDb === null && !none.digitalSilence, "no words, no measurement");
  const continuous = measurePauseNoise([{ start: 0, end: 10 }], 10, curve(10, -45, [{ start: 0, end: 10, db: -26 }]));
  assert(continuous.sample === null && continuous.noiseFloorDb === null, "no pause, no sample");
  near(continuous.speechLevelDb, -26, 0.1, "speech level still measured");
  console.log("no pauses: ok");
}

console.log("ALL PAUSE NOISE TESTS PASSED");
