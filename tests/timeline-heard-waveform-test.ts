/**
 * The timeline's waveform as heard (components/timeline/heardWaveform.ts):
 * the display scale fitted to the recording, which bars a column draws in
 * which layer as volume changes, mutes, leveling and cuts apply, and where
 * the bars go.
 * Run: bun tests/timeline-heard-waveform-test.ts
 */
import { composeGainCurve, dbToGain, type GainCurve } from "../lib/audio/envelope";
import type { VolumeRegion } from "../lib/audio/regions";
import type { WaveformPeaks } from "../lib/waveform";
import {
  columnBars,
  displayReference,
  REFERENCE_FILL,
  traceHeardWaveform,
  WAVE_FILL,
  waveScale,
  type HeardWaveform,
  type WaveLayer,
} from "../components/timeline/heardWaveform";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

/** An envelope from per-bucket amplitudes (0–127), symmetric about zero. */
function peaks(amplitudes: number[], bucketSize = 160): WaveformPeaks {
  const min = new Int8Array(amplitudes.length);
  const max = new Int8Array(amplitudes.length);
  amplitudes.forEach((a, i) => {
    min[i] = -a;
    max[i] = a;
  });
  return { bucketSize, sampleCount: amplitudes.length * bucketSize, min, max };
}

/** 160-sample buckets at 16 kHz: 100 per second. `seconds` of each amplitude in turn. */
function recording(parts: Array<[seconds: number, amplitude: number]>): WaveformPeaks {
  const amplitudes: number[] = [];
  for (const [seconds, amplitude] of parts) for (let i = 0; i < seconds * 100; i++) amplitudes.push(amplitude);
  return peaks(amplitudes);
}

let nextId = 1;
function region(start: number, end: number, level: number | "muted"): VolumeRegion {
  return { id: nextId++, start, end, gainDb: level === "muted" ? 0 : level, muted: level === "muted" };
}
const curveOf = (regions: VolumeRegion[]): GainCurve | null => composeGainCurve({ leveling: null, regions });

interface Bar {
  layer: WaveLayer;
  y: number;
  h: number;
}

/** The bars of every column, by column. */
function trace(input: Partial<HeardWaveform> & Pick<HeardWaveform, "waveform">): Map<number, Bar[]> {
  const columns = new Map<number, Bar[]>();
  traceHeardWaveform(
    { width: 100, pps: 10, scrollLeft: 0, duration: 10, cuts: [], curve: null, top: 50, bottom: 150, ...input },
    (layer, x, y, h) => {
      const bars = columns.get(x) ?? [];
      bars.push({ layer, y, h });
      columns.set(x, bars);
    }
  );
  return columns;
}

const layersOf = (bars: Bar[] | undefined) => (bars ?? []).map((b) => b.layer).join(",");
const heightOf = (bars: Bar[] | undefined, layer: WaveLayer) => bars?.find((b) => b.layer === layer)?.h ?? NaN;

// --- The recording's loud level ------------------------------------------------

assert(displayReference(peaks([0, 0, 1, 1, 0])) === 1, "near-silence only: full scale");
assert(displayReference(peaks([])) === 1, "nothing at all: full scale");
assert(displayReference(peaks(new Array(1000).fill(64))) === 64 / 127, "a steady level is its own");
{
  // A few clicks (under 0.1 % of the recording) don't set the level.
  const amplitudes = new Array(10_000).fill(40);
  for (let i = 0; i < 5; i++) amplitudes[i * 1000] = 127;
  assert(displayReference(peaks(amplitudes)) === 40 / 127, "clicks are ignored");
  // Near-silence doesn't drag it down, however much of it there is.
  const mostlySilent = [...new Array(9000).fill(1), ...new Array(1000).fill(50)];
  assert(displayReference(peaks(mostlySilent)) === 50 / 127, "pauses don't count");
}
{
  // The larger of either side of zero.
  const w = peaks([0]);
  w.min = Int8Array.of(-90, -10);
  w.max = Int8Array.of(10, 70);
  assert(displayReference(w) === 90 / 127, `asymmetric: ${displayReference(w) * 127}`);
}

// --- The display scale ----------------------------------------------------------

{
  const full = 90;
  const shown = waveScale(0.5, full);
  assert(shown(0) === 0, "silence has no height");
  assert(shown(-0.2) === 0, "nothing below zero");
  assert(near(shown(0.5), REFERENCE_FILL * full), `the loud level lands at ${REFERENCE_FILL}: ${shown(0.5)}`);
  assert(shown(0.25) < shown(0.5) && shown(0.5) < shown(0.75) && shown(0.75) < shown(1), "louder is taller");
  assert(shown(1) < full && shown(100) <= full, "a boost never reaches past full scale");
  assert(shown(0.25) > (REFERENCE_FILL * full) / 2, "it compresses: half the level is more than half the height");
  // A quiet recording fills the track just as a loud one does.
  assert(near(waveScale(0.05, full)(0.05), shown(0.5)), "fitted to the recording");
  assert(Number.isFinite(waveScale(0, full)(0.1)), "a zero level doesn't divide by zero");
}

// --- A column's bars --------------------------------------------------------------

{
  const bars = (recorded: number, heard: number) => {
    const out: string[] = [];
    columnBars(recorded, heard, (layer, h) => out.push(`${layer}:${h}`));
    return out.join(" ");
  };
  assert(bars(40, 40) === "core:40", "as recorded: the recording alone");
  assert(bars(40, 60) === "added:60 core:40", "louder: the extra behind the recording");
  assert(bars(40, 20) === "ghost:40 core:20", "quieter: what's left inside the recording's ghost");
  assert(bars(40, 0) === "ghost:40 core:0", "muted: nothing left inside the ghost");
}

// --- The waveform as heard ----------------------------------------------------------

// Ten seconds at a steady level: the band is 50–150 px, so full scale is 90 px and the level sits at 62 %.
const steady = recording([[10, 64]]);
const LEVEL_H = REFERENCE_FILL * 100 * WAVE_FILL;

{
  const columns = trace({ waveform: steady });
  assert(columns.size === 100, `one column per pixel: ${columns.size}`);
  for (const [x, bars] of columns) {
    assert(layersOf(bars) === "core", `nothing changed, column ${x}: ${layersOf(bars)}`);
    assert(near(bars[0].h, LEVEL_H, 1e-9), `at the recording's level: ${bars[0].h}`);
    assert(near(bars[0].y + bars[0].h / 2, 100), "centred in the band");
    assert(bars[0].y >= 50 && bars[0].y + bars[0].h <= 150, "inside the band");
  }
}

assert(trace({ waveform: null }).size === 0, "no waveform yet: nothing");
assert(trace({ waveform: steady, pps: 0 }).size === 0, "no scale: nothing");
assert(trace({ waveform: steady, top: 150, bottom: 150 }).size === 0, "no room: nothing");
assert(trace({ waveform: steady, duration: 5 }).size === 51, "it stops at the end of the media");
assert(trace({ waveform: steady, scrollLeft: 50 }).size === 51, "scrolled: the window's columns only");

{
  // Volume changes, a mute and a change too small to see, a second each.
  const curve = curveOf([region(2, 3, 6), region(4, 5, -6), region(6, 7, "muted"), region(8, 9, 0.5)]);
  const columns = trace({ waveform: steady, curve });
  const louder = columns.get(25);
  assert(layersOf(louder) === "added,core", `+6 dB grows past the recording: ${layersOf(louder)}`);
  assert(near(heightOf(louder, "core"), LEVEL_H, 1e-9), "the recording keeps its height inside it");
  assert(near(heightOf(louder, "added"), waveScale(64 / 127, 90)((64 / 127) * dbToGain(6)), 1e-9), "the extra is what +6 dB adds");
  assert(heightOf(louder, "added") < 90, "still inside the band");

  const quieter = columns.get(45);
  assert(layersOf(quieter) === "ghost,core", `−6 dB shrinks inside the recording: ${layersOf(quieter)}`);
  assert(near(heightOf(quieter, "ghost"), LEVEL_H, 1e-9), "the ghost is the recording");
  assert(heightOf(quieter, "core") < LEVEL_H / 1.5, "what's left is smaller");

  const muted = columns.get(65);
  assert(layersOf(muted) === "ghost,core" && heightOf(muted, "core") === 1, "muted: a flat line in the ghost");
  assert(near(heightOf(muted, "ghost"), LEVEL_H, 1e-9), "with the recording's outline around it");

  assert(layersOf(columns.get(85)) === "core", "under a decibel: drawn as recorded");
  assert(layersOf(columns.get(15)) === "core" && layersOf(columns.get(35)) === "core", "outside the changes: as recorded");

  // Each column takes the gain at its middle: the change's columns, and none either side.
  assert(layersOf(columns.get(19)) === "core" && layersOf(columns.get(20)) === "added,core", "starts with its first column");
  assert(layersOf(columns.get(29)) === "added,core" && layersOf(columns.get(30)) === "core", "ends with its last");
}

{
  // Cut audio is drawn as recorded, whatever the gain over it.
  const curve = curveOf([region(1, 4, 6)]);
  const columns = trace({ waveform: steady, curve, cuts: [{ start: 2, end: 3 }, { start: 5, end: 5.5 }] });
  assert(layersOf(columns.get(25)) === "cut", `cut, not louder: ${layersOf(columns.get(25))}`);
  assert(near(heightOf(columns.get(25), "cut"), LEVEL_H, 1e-9), "at the recording's height");
  assert(layersOf(columns.get(15)) === "added,core" && layersOf(columns.get(35)) === "added,core", "louder either side of it");
  assert(layersOf(columns.get(52)) === "cut" && layersOf(columns.get(55)) === "core", "a second cut, then as recorded");
}

{
  // Leveling evens the waveform out: a quiet phrase lifted and a loud one lowered end up closer.
  const uneven = recording([[5, 20], [5, 100]]);
  const reference = displayReference(uneven);
  const shown = waveScale(reference, 90);
  const lift = dbToGain(8);
  const lower = dbToGain(-4);
  const curve: GainCurve = { times: [0, 4.99, 5.01, 10], gains: [lift, lift, lower, lower] };
  const columns = trace({ waveform: uneven, curve });
  const quiet = columns.get(20);
  const loud = columns.get(80);
  assert(layersOf(quiet) === "added,core" && layersOf(loud) === "ghost,core", "the quiet one grows, the loud one shrinks");
  const recordedGap = heightOf(loud, "ghost") - heightOf(quiet, "core");
  const heardGap = heightOf(loud, "core") - heightOf(quiet, "added");
  assert(heardGap < recordedGap / 2, `evened out: ${recordedGap.toFixed(1)} px apart as recorded, ${heardGap.toFixed(1)} px as heard`);
  assert(near(heightOf(quiet, "added"), shown((20 / 127) * lift), 1e-9), "each by its own gain");
}

{
  // A quiet recording fills the track as a loud one does, and the level is worked out once per waveform.
  const quiet = recording([[10, 8]]);
  const columns = trace({ waveform: quiet });
  assert(near(heightOf(columns.get(50), "core"), LEVEL_H, 1e-9), "a quiet recording sits at the same height");
  assert(near(heightOf(trace({ waveform: quiet }).get(50), "core"), LEVEL_H, 1e-9), "and again from the cache");
}

console.log("ALL TIMELINE HEARD WAVEFORM TESTS PASSED");
