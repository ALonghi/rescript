/**
 * Selection volume, the composed gain curve, the export's audio filtergraph
 * and request validation, the engine-agnostic export steps (with fake
 * ports), the WAV writer, undo history, and the store's audio actions.
 * Run: bun tests/audio-curve-test.ts
 */
import {
  applyVolumeChange,
  MAX_VOLUME_REGIONS,
  normalizeVolumeRegions,
  REGION_EDGE_PAD_S,
  selectionSpans,
  volumeOfSpans,
  type VolumeRegion,
} from "../lib/audio/regions";
import {
  composeGainCurve,
  dbToGain,
  LEVELING_MAX_STEP_DB,
  levelingPoints,
  gainAt,
  gainSampler,
  REGION_RAMP_S,
  regionPoints,
  renderGainSamples,
  simplifyCurve,
} from "../lib/audio/envelope";
import {
  audioMasterChain,
  audioSegmentParts,
  parseAudioRequest,
  parseAudioStream,
  segmentFades,
  UNPROCESSED_AUDIO,
  type AudioGraph,
} from "../lib/audio/exportGraph";
import { ENVELOPE_PAD_S, prepareAudioGraph, renderProgress } from "../lib/audio/exportJob";
import { limitedGainDb } from "../lib/audio/loudness";
import { encodeFloatWav } from "../lib/audio/wav";
import { compressorMakeupDb, PREVIEW_LIMITER } from "../lib/audio/previewGain";
import { buildLoudnessMeasure, type ExportPlan } from "../lib/exportArgs";
import { parseExportRequest } from "../lib/exportRequest";
import { beginGestureEdit, commitEdit, endGestureEdit, redoEdit, undoEdit, type HistoryState } from "../lib/store/history";
import { audioStateFromProject } from "../lib/store/audioSlice";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function near(actual: number, expected: number, eps: number, msg: string) {
  assert(Math.abs(actual - expected) <= eps, `${msg}: expected ${expected}±${eps}, got ${actual}`);
}

const words = [
  { id: 1, start: 0.5, end: 0.9 },
  { id: 2, start: 1.0, end: 1.4 },
  { id: 3, start: 2.0, end: 2.3 },
  { id: 4, start: 2.3, end: 2.8 },
  { id: 5, start: 3.5, end: 4.0 },
];

async function main() {
  // A selection becomes one span per run of consecutive words, reaching into
  // the pauses around it but never past halfway to the next word.
  {
    const spans = selectionSpans(words, [2, 3, 5], 10);
    assert(spans.length === 2, `two runs: ${JSON.stringify(spans)}`);
    near(spans[0].start, 0.95, 1e-9, "a 0.1 s pause before: halfway, not the full pad");
    near(spans[0].end, 2.3, 1e-9, "abutting next word: no padding");
    near(spans[1].start, 3.5 - REGION_EDGE_PAD_S, 1e-9, "second run padded");
    near(spans[1].end, 4.0 + REGION_EDGE_PAD_S, 1e-9, "padded after the last word");
    const tight = selectionSpans([{ id: 1, start: 1, end: 1.5 }, { id: 2, start: 1.54, end: 2 }], [2], 3);
    near(tight[0].start, 1.52, 1e-9, "a short pause is split halfway");
    assert(selectionSpans(words, [], 10).length === 0, "no selection, no spans");
  }

  // Setting volume carves, splits and merges; clearing removes.
  {
    let regions: VolumeRegion[] = [];
    let nextId = 1;
    ({ regions, nextId } = applyVolumeChange(regions, [{ start: 1, end: 5 }], { gainDb: 6, muted: false }, nextId));
    assert(regions.length === 1 && regions[0].gainDb === 6, "one +6 dB region");
    ({ regions, nextId } = applyVolumeChange(regions, [{ start: 2, end: 3 }], { gainDb: 0, muted: true }, nextId));
    assert(regions.length === 3, `split around a mute: ${JSON.stringify(regions)}`);
    assert(regions[1].muted && regions[1].start === 2 && regions[1].end === 3, "mute in the middle");
    assert(regions[0].end === 2 && regions[2].start === 3 && regions[2].gainDb === 6, "outside parts keep +6 dB");
    assert(new Set(regions.map((r) => r.id)).size === 3, "split parts get their own ids");
    const mixed = volumeOfSpans(regions, [{ start: 1.5, end: 2.5 }]);
    assert(mixed.mixed, "a span over two levels is mixed");
    const muted = volumeOfSpans(regions, [{ start: 2.1, end: 2.9 }]);
    assert(muted.muted && !muted.mixed, "a span inside the mute reads muted");
    ({ regions, nextId } = applyVolumeChange(regions, [{ start: 2, end: 3 }], { gainDb: 6, muted: false }, nextId));
    assert(regions.length === 1 && regions[0].start === 1 && regions[0].end === 5, "same level again merges back into one");
    const same = applyVolumeChange(regions, [{ start: 2, end: 3 }], { gainDb: 6, muted: false }, nextId);
    assert(same.regions === regions, "no change returns the same array (no undo step)");
    ({ regions } = applyVolumeChange(regions, [{ start: 0, end: 10 }], { gainDb: 0, muted: false }, nextId));
    assert(regions.length === 0, "0 dB unmuted clears");
    const clamped = applyVolumeChange([], [{ start: 0, end: 1 }], { gainDb: 99, muted: false }, 1);
    assert(clamped.regions[0].gainDb === 12, "gain is clamped to the range");
    const uncovered = volumeOfSpans([], [{ start: 0, end: 1 }]);
    assert(uncovered.gainDb === 0 && !uncovered.muted && !uncovered.mixed, "nothing set reads 0 dB");
  }

  // Regions from storage: garbage dropped, overlaps resolved, ids unique.
  {
    const n = normalizeVolumeRegions([
      { id: 1, start: 0, end: 2, gainDb: 3, muted: false },
      { id: 1, start: 1, end: 3, gainDb: -50, muted: true },
      { id: 9, start: 5, end: 4 },
      "nope",
      { start: NaN, end: 1 },
    ]);
    assert(n.length === 2, `two valid regions: ${JSON.stringify(n)}`);
    assert(n[0].end === 1 && n[1].muted && n[1].gainDb === -24, "later entry wins the overlap, gain clamped");
    assert(n[0].id !== n[1].id, "ids made unique");
    assert(normalizeVolumeRegions(undefined).length === 0, "older projects have none");
    const split = normalizeVolumeRegions([
      { id: 4, start: 0, end: 10, gainDb: -6, muted: false },
      { id: 8, start: 4, end: 6, gainDb: 0, muted: true },
      { id: 2, start: 20, end: 21, gainDb: 3, muted: false },
      { id: 3, start: 30, end: 30 + 1e-7, gainDb: 3, muted: false },
      { id: 6, start: 40, end: 42, gainDb: 3, muted: false },
      { id: 7, start: 41, end: 42 - 1e-7, gainDb: 0, muted: true },
    ]);
    const shape = split.map((r) => [r.id, r.start, r.end]);
    assert(
      JSON.stringify(shape) === JSON.stringify([[4, 0, 4], [8, 4, 6], [9, 6, 10], [2, 20, 21], [3, 30, 30 + 1e-7], [6, 40, 41], [7, 41, 42 - 1e-7]]),
      `saved ids stay, a split's far part numbers on, a tiny entry stays, a sliver goes: ${JSON.stringify(shape)}`
    );
  }

  // Read as if set one after the other: every point has the level of the
  // last entry over it. Checked against that rule on random hand-made lists
  // with shared ends, repeated levels, duplicate, bad and huge ids.
  {
    let seed = 12345;
    const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
    const ids: unknown[] = [1, 2, 3, 3, 7, 0, -4, "5", 2 ** 60, Number.MAX_SAFE_INTEGER];
    const levels = [{ gainDb: -6, muted: false }, { gainDb: 3, muted: false }, { gainDb: 0, muted: true }, { gainDb: 0, muted: true, bleep: true }];
    const level = (r: { gainDb: number; muted: boolean; bleep?: boolean } | undefined) =>
      !r ? "none" : r.muted ? (r.bleep ? "bleep" : "mute") : `${r.gainDb} dB`;
    for (let trial = 0; trial < 400; trial++) {
      const raw = Array.from({ length: 1 + Math.floor(rand() * 12) }, () => {
        const start = Math.floor(rand() * 40) / 4;
        return { id: pick(ids), start, end: start + (1 + Math.floor(rand() * 12)) / 4, ...pick(levels) };
      });
      const n = normalizeVolumeRegions(raw);
      for (let t = 1 / 16; t < 14; t += 1 / 8) {
        const want = level(raw.filter((r) => r.start <= t && t < r.end).at(-1));
        const got = level(n.find((r) => r.start <= t && t < r.end));
        assert(got === want, `trial ${trial} at ${t}: ${got}, set in order ${want}`);
      }
      n.forEach((r, i) => {
        const prev = n[i - 1];
        assert(!prev || r.start >= prev.end, "in time order, no overlaps");
        assert(!prev || r.start > prev.end || level(r) !== level(prev), "touching ones at one level joined");
        assert(Number.isSafeInteger(r.id) && r.id > 0 && r.id < 100, "ids number on from the saved ones, never from a huge one");
      });
      assert(new Set(n.map((r) => r.id)).size === n.length, "ids unique");
      assert(JSON.stringify(normalizeVolumeRegions(n)) === JSON.stringify(n), "reading them again changes nothing");
    }
  }

  // A hand-made file with any number of regions opens at once. Before the
  // cap and the one-pass overlap resolution, 100,000 regions apart took 93 s
  // and 10,000 nested ones 3.9 s. The first MAX_VOLUME_REGIONS entries are
  // read and the first MAX_VOLUME_REGIONS regions in time kept, the same way
  // every time; touching ones at one level are joined rather than dropped.
  {
    const BUDGET_MS = 1000;
    const many = (n: number, f: (i: number) => object) => Array.from({ length: n }, (_, i) => f(i));
    const timed = (raw: unknown[], what: string) => {
      const t0 = performance.now();
      const out = normalizeVolumeRegions(raw);
      const ms = performance.now() - t0;
      assert(ms < BUDGET_MS, `${what}: ${ms.toFixed(0)} ms`);
      console.log(`  normalizeVolumeRegions, ${what}: ${ms.toFixed(1)} ms`);
      return out;
    };
    const apart = many(100_000, (i) => ({ id: i + 1, start: i * 0.1, end: i * 0.1 + 0.05, gainDb: -6, muted: false }));
    const a = timed(apart, "100,000 apart");
    assert(a.length === MAX_VOLUME_REGIONS && a.at(-1)!.id === MAX_VOLUME_REGIONS, "the first ones in the file, as saved");
    assert(JSON.stringify(normalizeVolumeRegions(apart)) === JSON.stringify(a), "the same every time");
    // One long mute cut up by changes inside it: twice the pieces; the earliest kept.
    const cutUp = [{ id: 1, start: 0, end: 1e6, gainDb: 0, muted: true }, ...many(99_999, (i) => ({ id: i + 2, start: i * 10 + 1, end: i * 10 + 2, gainDb: -6, muted: false }))];
    const c = timed(cutUp, "100,000, one mute cut up");
    assert(c.length === MAX_VOLUME_REGIONS && c.every((r, i) => i === 0 || r.start >= c[i - 1].end), "capped to the earliest, in order");
    assert(c[0].muted && c[0].end === 1 && c[1].gainDb === -6 && c[2].muted && c[2].id === MAX_VOLUME_REGIONS + 1, "the mute's pieces around the changes");
    const touching = timed(many(100_000, (i) => ({ id: i + 1, start: i / 4, end: (i + 1) / 4, gainDb: -6, muted: false })), "100,000 touching");
    assert(touching.length === 1 && touching[0].end === MAX_VOLUME_REGIONS / 4, "joined into one");
    const nested = timed(many(MAX_VOLUME_REGIONS, (i) => ({ id: i + 1, start: i / 1000, end: 1000 - i / 1000, gainDb: (i % 7) - 3, muted: false })), "10,000 nested");
    const inner = nested.at(-1)!;
    assert(
      nested.length === MAX_VOLUME_REGIONS && nested[0].id === 1 && inner.id === MAX_VOLUME_REGIONS && inner.end === 1000 - (MAX_VOLUME_REGIONS - 1) / 1000,
      "nested: each one's near part up to the innermost, whole; the far parts are past the cap"
    );
    // Opening a project reads them through the audio slice (lib/store.ts `openProject`).
    const opened = audioStateFromProject({ volumeRegions: apart });
    assert(opened.volumeRegions.length === MAX_VOLUME_REGIONS && opened.nextVolumeRegionId === MAX_VOLUME_REGIONS + 1, "opened capped, new ids after them");
  }

  // The region curve: ramps centred on the edges, unity between.
  {
    const pts = regionPoints([{ id: 1, start: 1, end: 2, gainDb: 0, muted: true }]);
    const half = REGION_RAMP_S / 2;
    assert(JSON.stringify(pts.times) === JSON.stringify([1 - half, 1 + half, 2 - half, 2 + half]), `ramp times ${pts.times}`);
    assert(JSON.stringify(pts.gains) === JSON.stringify([1, 0, 0, 1]), "mute ramps to silence and back");
    near(gainAt(pts, 1), 0.5, 1e-9, "halfway down at the edge");
    near(gainAt(pts, 0.5), 1, 1e-9, "unity before");
    const touching = regionPoints([
      { id: 1, start: 1, end: 2, gainDb: 6, muted: false },
      { id: 2, start: 2, end: 3, gainDb: 0, muted: true },
    ]);
    assert(!touching.gains.slice(1, -1).includes(1), "touching regions ramp straight from one level to the next");
  }

  // Composition: leveling × regions, null when it does nothing, simplified
  // within ~0.05 dB of the exact product.
  {
    const hopS = 0.01;
    const gainsDb = new Float32Array(2000);
    for (let i = 0; i < gainsDb.length; i++) gainsDb[i] = 6 * Math.sin(i / 150);
    const regions: VolumeRegion[] = [{ id: 1, start: 5, end: 6, gainDb: 0, muted: true }];
    const curve = composeGainCurve({ leveling: levelingPoints({ gainsDb, hopS }), regions })!;
    assert(curve.times.length < gainsDb.length / 3, `simplified to ${curve.times.length} points`);
    assert(curve.times[0] === 0, "starts at 0");
    const at = gainSampler(curve);
    let worst = 0;
    for (let i = 10; i < gainsDb.length - 10; i++) {
      const t = (i + 0.5) * hopS;
      if (t > 5 - 0.02 && t < 6 + 0.02) continue;
      const exact = dbToGain(gainsDb[i]);
      worst = Math.max(worst, Math.abs(20 * Math.log10(at(t) / exact)));
    }
    assert(worst < 0.1, `simplified curve within 0.1 dB (worst ${worst.toFixed(3)})`);
    assert(at(5.5) === 0, "muted in the middle of the mute");
    assert(composeGainCurve({ leveling: null, regions: [] }) === null, "nothing on, no curve");
    assert(composeGainCurve({ leveling: levelingPoints({ gainsDb: new Float32Array(100), hopS }), regions: [] }) === null, "0 dB leveling, no curve");
    // Leveling breakpoints: the steps between them stay small enough for the
    // linear-gain interpolation to track the dB curve.
    const pts = levelingPoints({ gainsDb, hopS });
    assert(pts.times.length < gainsDb.length / 10, `leveling reduced to ${pts.times.length} breakpoints`);
    assert(pts.gainsDb.every((g, i) => i === 0 || Math.abs(g - pts.gainsDb[i - 1]) <= LEVELING_MAX_STEP_DB + 1e-6), "no step over the cap");
    // Backwards jumps re-seek.
    near(at(1), gainAt(curve, 1), 1e-12, "sampler after a backwards jump");
    // Rendering at the envelope rate.
    const samples = renderGainSamples(curve, 1000, 20000);
    near(samples[5500], 0, 1e-12, "rendered mute");
    near(samples[1000], gainAt(curve, 1), 1e-6, "rendered value");
    const s2 = simplifyCurve({ times: [0, 1, 2, 3], gains: [1, 1, 1, 1] });
    assert(s2.times.length === 2, "flat line keeps its ends only");
  }

  // ffmpeg's stream dump: rate and channel count of input #0's first audio.
  {
    const dump = [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'input_video':",
      "  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1920x1080, 30 fps",
      "  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)",
    ].join("\n");
    assert(JSON.stringify(parseAudioStream(dump)) === JSON.stringify({ sampleRate: 48000, channels: 2, layout: "stereo" }), "stereo aac");
    assert(parseAudioStream("  Stream #0:0: Audio: pcm_s16le, 44100 Hz, mono, s16")?.channels === 1, "mono");
    assert(parseAudioStream("  Stream #0:1: Audio: aac, 44100 Hz, 5.1(side), fltp")?.channels === 6, "5.1(side)");
    assert(parseAudioStream("  Stream #0:0: Audio: pcm_s16le, 48000 Hz, 3 channels, s16")?.channels === 3, "unspecified layout");
    assert(parseAudioStream("  Stream #1:0: Audio: pcm_f32le, 1000 Hz, mono, flt") === null, "other inputs ignored");
    assert(parseAudioStream("  Stream #0:0: Audio: x, 48000 Hz, weird-layout, s16") === null, "unknown layout");
  }

  // The filtergraph: envelope matched to the source, one copy per segment,
  // fades inside each, gain and limiter after the concat.
  {
    const graph: AudioGraph = {
      sampleRate: 44100,
      channels: 2,
      envelope: { path: "/env.wav", stream: { sampleRate: 44100, channels: 2 } },
      gainDb: 12.345,
      limit: true,
      oversample: false,
    };
    const parts = audioSegmentParts([{ start: 0, end: 1 }, { start: 2, end: 3.5 }], graph);
    assert(parts[0] === "[1:a]aresample=44100,pan=2c|c0=c0|c1=c0[env]", parts[0]);
    assert(parts[1] === "[0:a][env]amultiply[lev]", parts[1]);
    // Shared by the ranges' trims in second-long chunks; each range held to its own length.
    assert(parts[2] === "[lev]asetnsamples=n=48000:p=0,asplit=2[seg0][seg1]", parts[2]);
    assert(parts[3].startsWith("[seg0]atrim=start=0.000:end=1.000,apad=whole_dur=1.0000,asetpts=N/SR/TB,afade=t=in"), parts[3]);
    assert(parts[4].includes("afade=t=out:st=1.4950:d=0.0050[a1]"), parts[4]);
    const single = audioSegmentParts([{ start: 0, end: 1 }], graph);
    assert(single[1] === "[0:a][env]amultiply[lev]" && single[2].startsWith("[lev]atrim"), "one range needs no split");
    const convert = audioSegmentParts([{ start: 0, end: 1 }], { ...graph, envelope: { path: "x", stream: { sampleRate: 48000, channels: 2, convert: true } } });
    assert(convert[0] === "[0:a]aresample=48000,aformat=channel_layouts=stereo[src]", convert[0]);
    assert(convert[2] === "[src][env]amultiply[lev]", convert[2]);
    assert(audioMasterChain(graph, "[cat]", "[outa]") === "[cat]volume=12.35dB,alimiter=limit=0.8222:level=0:latency=1[outa]", "master chain");
    assert(
      audioMasterChain({ ...graph, oversample: true }, "[cat]", "[outa]") ===
        "[cat]volume=12.35dB,aresample=176400:filter_size=8,alimiter=limit=0.8222:level=0:latency=1,aresample=44100:filter_size=8[outa]",
      "oversampled limiter returns to the source rate"
    );
    const surround = audioMasterChain(
      { ...graph, envelope: null, channels: 6, oversample: true },
      "[cat]",
      "[outa]"
    )!;
    assert(surround.startsWith("[cat]volume=12.35dB,aresample=176400:filter_size=8,asplit=6[outas0]"), surround);
    assert(surround.includes("[outas5]pan=mono|c0=c5,alimiter=limit=0.7328:level=0:latency=1[outad5]"), `surround limits 1 dB lower: ${surround}`);
    assert(surround.endsWith("[outad0][outad1][outad2][outad3][outad4][outad5]join=inputs=6:channel_layout=6c,aresample=44100:filter_size=8[outa]"), surround);
    const side = audioMasterChain({ ...graph, envelope: null, channels: 6, layout: "5.1(side)" }, "[cat]", "[outa]")!;
    assert(side.endsWith("join=inputs=6:channel_layout=5.1(side)[outa]"), `layout put back by name: ${side}`);
    assert(audioMasterChain(UNPROCESSED_AUDIO, "[cat]", "[outa]") === null, "no master chain when unprocessed");
    assert(segmentFades(0.01) === ",afade=t=in:d=0.0025,afade=t=out:st=0.0075:d=0.0025", "short segments fade a quarter each");
    const measure = buildLoudnessMeasure([{ start: 0, end: 1 }], graph);
    assert(measure.filter.endsWith("[cat]ebur128@rsmeasure=framelog=verbose:peak=sample[outa0]") && !measure.filter.includes("volume="), "measure is pre-gain");
    assert(JSON.stringify(measure.inputArgs) === JSON.stringify(["-i", "/env.wav"]), "measure reads the envelope");
    const trials = buildLoudnessMeasure([{ start: 0, end: 1 }], { ...graph, oversample: true }, [10, 12]);
    assert(trials.filter.includes("[cat]asplit=2[m0][m1]"), "one copy per trial gain");
    assert(trials.filter.includes("[m1]volume=12.00dB,aresample=176400") && trials.filter.includes("ebur128@rstrial1=framelog=verbose[outa1]"), trials.filter);
    assert(JSON.stringify(trials.streamArgs) === JSON.stringify(["-map", "[outa0]", "-map", "[outa1]"]), "both trials mapped");
  }

  // Requests across the desktop boundary are validated.
  {
    const ok = parseAudioRequest({ duration: 10, curve: { times: [0, 1, 2], gains: [1, 2, 0] }, loudnessTarget: -16 });
    assert(ok?.curve?.times.length === 3 && ok.loudnessTarget === -16, "valid request");
    for (const bad of [
      null, {}, { duration: -1 }, { duration: 1e9 },
      { duration: 10, loudnessTarget: 0 },
      { duration: 10, loudnessTarget: "loud" },
      { duration: 10, curve: { times: [1, 0], gains: [1, 1] } },
      { duration: 10, curve: { times: [0, 1], gains: [1] } },
      { duration: 10, curve: { times: [0], gains: [1000] } },
      { duration: 10, curve: { times: [0], gains: [NaN] } },
      { duration: 10, curve: { times: [0, 500], gains: [1, 1] } },
    ]) {
      assert(parseAudioRequest(bad) === null, `rejects ${JSON.stringify(bad)}`);
    }
    const base = { kind: "audio", keepRanges: [{ start: 0, end: 1 }], editedDuration: 1, options: { format: "m4a" } };
    assert(parseExportRequest({ ...base, audio: { duration: 5, loudnessTarget: -14 } })?.audio?.loudnessTarget === -14, "export request carries audio");
    assert(parseExportRequest({ ...base, audio: { duration: 5, loudnessTarget: 3 } }) === null, "a bad audio request fails the export request");
    assert(parseExportRequest(base)?.audio === undefined, "audio is optional");
  }

  // The export's steps, with fake engine I/O. `summary` is what ebur128
  // would log for the edit before gain: loudness and sample peak.
  {
    const calls: string[] = [];
    const plans: ExportPlan[] = [];
    const ports = ({ probe = "  Stream #0:0: Audio: aac, 48000 Hz, mono, fltp", lufs = -30, peak = -12 } = {}) => ({
      sourcePath: "/src",
      probeSource: async () => {
        calls.push("probe");
        return probe;
      },
      writeEnvelope: async (samples: Float32Array, rate: number) => {
        calls.push(`write:${samples.length}@${rate}`);
        return "/env.wav";
      },
      measure: async (plan: ExportPlan, onRatio: (r: number) => void) => {
        calls.push("measure");
        plans.push(plan);
        onRatio(0.5);
        if (!plan.filter.includes("ebur128@rstrial0")) {
          return `[ebur128@rsmeasure @ 0x1] Summary:\n  I:  ${lufs} LUFS\n  Sample peak:\n    Peak: ${peak} dBFS`;
        }
        // Through the limiter: each extra dB of gain only adds half a dB.
        const g0 = Number(/\[m0\]volume=(-?[\d.]+)dB/.exec(plan.filter)![1]);
        const at = (g: number) => lufs + g - 1 - (g - g0) / 2;
        return `[ebur128@rstrial0 @ 0x1] Summary:\n  I:  ${at(g0)} LUFS\n[ebur128@rstrial1 @ 0x2] Summary:\n  I:  ${at(g0 + 2)} LUFS`;
      },
    });
    const progress: number[] = [];
    const opts = { measureShare: 0.2, onProgress: (r: number) => progress.push(r) };
    const keep = [{ start: 0, end: 2 }];
    const none = await prepareAudioGraph(undefined, keep, ports(), opts);
    assert(none.graph === UNPROCESSED_AUDIO && calls.length === 0, "no request: nothing runs");

    // A curve whose peaks stay well under the ceiling: one pass, plain limiter.
    const curve = { times: [0, 1], gains: [1, 0.5] };
    const onlyCurve = await prepareAudioGraph({ duration: 3, curve }, keep, ports(), opts);
    assert(calls.join() === `probe,write:${(3 + ENVELOPE_PAD_S) * 1000}@1000,measure`, `curve: probe, write, measure (${calls})`);
    const g = onlyCurve.graph;
    assert(g.envelope?.stream.channels === 1 && g.limit && !g.oversample && g.gainDb === 0 && g.sampleRate === 48000, "curve alone: plain limiter, no gain");
    assert(onlyCurve.progressStart === 0.2 && progress.includes(0.1), `progress ${progress}`);
    near(renderProgress(0.2, 0.5), 0.6, 1e-12, "render fills the rest of the bar");

    // A target with headroom to spare: the first measurement is exact.
    calls.length = 0;
    const easy = await prepareAudioGraph({ duration: 3, loudnessTarget: -16 }, keep, ports({ lufs: -30, peak: -25 }), opts);
    assert(calls.join() === "probe,measure" && easy.graph.envelope === null, `target alone: no envelope (${calls})`);
    assert(!easy.graph.oversample && easy.graph.gainDb === 14, "peaks stay clear: gain straight from the measurement");

    // Peaks that will hit the limiter: oversample, and a second pass with two
    // trial gains finds the gain that lands on the target through it.
    calls.length = 0;
    plans.length = 0;
    progress.length = 0;
    const hard = await prepareAudioGraph({ duration: 3, curve, loudnessTarget: -16 }, keep, ports({ probe: "garbage", peak: -14 }), opts);
    assert(calls.join() === `probe,write:${(3 + ENVELOPE_PAD_S) * 1000}@1000,measure,measure`, `two passes (${calls})`);
    assert(hard.graph.envelope?.stream.convert === true && hard.graph.sampleRate === 48000, "unreadable source format falls back to converting");
    assert(hard.graph.oversample && hard.graph.limit, "limiter oversampled");
    assert(plans[0].filter.includes("ebur128@rsmeasure") && !plans[0].filter.includes("volume="), "pass 1 is pre-gain");
    assert(plans[1].filter.includes("[m0]volume=14.00dB") && plans[1].filter.includes("[m1]volume=16.00dB"), "pass 2 tries 14 and 16 dB");
    // Fake: 14 dB → -17 LUFS, slope 0.5 → +2 dB more lands on -16.
    near(hard.graph.gainDb, 16, 1e-9, "interpolated gain");
    assert(progress.join() === "0.025,0.125,0.2", `two-pass progress never steps back (${progress})`);
    near(limitedGainDb(-16, { gainDb: 10, lufs: -18 }, { gainDb: 12, lufs: -18 }), 18, 1e-9, "a flat slope is bounded (0.2) and the step capped at +8 dB");
    near(limitedGainDb(-16, { gainDb: 10, lufs: null }, { gainDb: 12, lufs: null }), 10, 1e-9, "no reading keeps the first gain");
  }

  // The preview limiter takes back the make-up gain Web Audio adds. Measured
  // in Chromium: a -12 dBFS and a -3 dBFS sine pass at 0.00 dB, and +6 dBFS
  // comes out at -0.9 dBFS.
  near(compressorMakeupDb(PREVIEW_LIMITER.thresholdDb, PREVIEW_LIMITER.ratio), 0.855, 1e-9, "preview limiter make-up");

  // The WAV the envelope travels in.
  {
    const wav = encodeFloatWav(new Float32Array([0.5, 1]), 1000);
    const view = new DataView(wav.buffer);
    assert(String.fromCharCode(...wav.slice(0, 4)) === "RIFF" && String.fromCharCode(...wav.slice(8, 12)) === "WAVE", "RIFF/WAVE");
    assert(view.getUint16(20, true) === 3 && view.getUint16(22, true) === 1 && view.getUint32(24, true) === 1000, "float mono 1 kHz");
    assert(view.getUint32(40, true) === 8 && view.getFloat32(44, true) === 0.5 && wav.length === 52, "data chunk");
  }

  // Undo history covers volume regions.
  {
    const region: VolumeRegion = { id: 1, start: 0, end: 1, gainDb: 0, muted: true };
    let s: HistoryState = { words: [], speakers: [], manualCuts: [], sceneBoundaries: [], volumeRegions: [], insertions: [], speedRegions: [], markers: [], past: [], future: [], gestureActive: false };
    s = { ...s, ...commitEdit(s, { volumeRegions: [region] }, "history.mute") };
    assert(s.past.length === 1 && s.volumeRegions.length === 1, "commit pushes an undo entry");
    s = { ...s, ...undoEdit(s)! };
    assert(s.volumeRegions.length === 0 && s.future.length === 1, "undo restores regions");
    s = { ...s, ...redoEdit(s)! };
    assert(s.volumeRegions.length === 1 && s.past.length === 1, "redo reapplies");
    assert(undoEdit({ ...s, past: [] }) === null && redoEdit(s) === null, "nothing to undo / redo");
    const before = s.volumeRegions;
    s = { ...s, ...beginGestureEdit(s)! };
    s = { ...s, ...commitEdit(s, { volumeRegions: [] }, "history.volume") };
    assert(s.past.length === 2, "edits during a gesture share its one undo entry");
    s = { ...s, ...commitEdit(s, { volumeRegions: before }, "history.volume") };
    const ended = endGestureEdit(s)!;
    assert(!ended.changed && ended.update.past?.length === 1, "a gesture that ends where it began leaves no undo entry");
  }

  console.log("ALL AUDIO CURVE TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
