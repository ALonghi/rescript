/**
 * The audio analysis, the voice leveler, loudness and suggestions — pure
 * modules under lib/audio, checked on synthetic signals with known levels.
 * Run: bun tests/audio-leveling-test.ts
 */
import { DEFAULT_CLEANUP_SETTINGS } from "../lib/audio/cleanupSettings";
import { analyzeAudio, EXTRACTED_SAMPLE_RATE, kWeightingFilters } from "../lib/audio/analysis";
import { LEVELER, levelingGainOver, levelingGains, levelingPassages } from "../lib/audio/leveler";
import {
  estimateEditLoudness,
  integratedLoudness,
  loudnessGainDb,
  MAX_LOUDNESS_GAIN_DB,
  parseEbur128Summary,
  readEbur128,
  MEASURE_INSTANCE,
  trialInstance,
} from "../lib/audio/loudness";
import { composeGainCurve } from "../lib/audio/envelope";
import { audioSuggestions, recommendedLoudnessTarget } from "../lib/audio/suggestions";
import { DEFAULT_AUDIO_SETTINGS, normalizeAudioSettings } from "../lib/audio/settings";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function near(actual: number | null, expected: number, eps: number, msg: string) {
  assert(actual !== null && Math.abs(actual - expected) <= eps, `${msg}: expected ${expected}±${eps}, got ${actual}`);
}

const SR = EXTRACTED_SAMPLE_RATE;

/** A sine of `amplitude` at `hz`, `seconds` long. */
function sine(hz: number, amplitude: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / SR);
  return out;
}

/** Deterministic noise in [-1, 1). */
function noise(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 31 - 1;
  };
}

/**
 * Speech-like test signal: 1.6 s phrases of band-limited noise at `levels[k]`
 * dB (relative), separated by 0.4 s pauses of very quiet room noise. Returns
 * the samples and the phrases as "words".
 */
function phrases(levels: number[], { roomDb = -80, seed = 7 } = {}) {
  const rand = noise(seed);
  const phraseS = 1.6;
  const pauseS = 0.4;
  const total = levels.length * (phraseS + pauseS);
  const out = new Float32Array(Math.round(total * SR));
  const words: Array<{ start: number; end: number }> = [];
  const room = Math.pow(10, roomDb / 20);
  let lp = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const k = Math.floor(t / (phraseS + pauseS));
    const inPhrase = t - k * (phraseS + pauseS) < phraseS;
    // A one-pole low-pass keeps the energy in the speech band.
    lp += 0.3 * (rand() - lp);
    const gain = inPhrase ? 0.2 * Math.pow(10, levels[k] / 20) : room;
    out[i] = lp * gain + room * rand();
  }
  levels.forEach((_, k) => {
    const start = k * (phraseS + pauseS);
    words.push({ start, end: start + phraseS });
  });
  return { samples: out, words, phraseS, pauseS };
}

function main() {
  // K-weighting at 16 kHz is the BS.1770 filter: ~+0 dB at 1 kHz, the
  // shelf's ~+4 dB well above 2 kHz, and the high-pass cuts 20 Hz.
  {
    const [shelf, hp] = kWeightingFilters(SR);
    const response = (f: number) => {
      const w = (2 * Math.PI * f) / SR;
      const mag = (b: typeof shelf) => {
        const re = (c: number[]) => c[0] + c[1] * Math.cos(-w) + c[2] * Math.cos(-2 * w);
        const im = (c: number[]) => c[1] * Math.sin(-w) + c[2] * Math.sin(-2 * w);
        const num = [b.b0, b.b1, b.b2];
        const den = [1, b.a1, b.a2];
        return Math.hypot(re(num), im(num)) / Math.hypot(re(den), im(den));
      };
      return 20 * Math.log10(mag(shelf) * mag(hp));
    };
    near(response(1000), 0.7, 0.4, "K-weighting at 1 kHz");
    near(response(5000), 4, 0.5, "K-weighting shelf at 5 kHz");
    assert(response(20) < -10, "K-weighting high-pass cuts 20 Hz");
  }

  // Integrated loudness of a steady sine matches BS.1770, which is calibrated
  // so a full-scale 1 kHz sine reads -3.01 LUFS: at -20 dBFS, -23.01.
  {
    const a = analyzeAudio(sine(1000, 0.1, 5), SR);
    near(integratedLoudness(a.loudnessPower, a.hopS), -23.01, 0.1, "sine loudness");
    assert(integratedLoudness(new Float32Array(10), a.hopS) === null, "under 400 ms has no loudness");
    assert(integratedLoudness(new Float32Array(1000), a.hopS) === null, "silence has no loudness");
  }

  // The edit's estimate follows the kept ranges and the gain curve.
  {
    const quiet = sine(1000, 0.01, 4);
    const loud = sine(1000, 0.1, 4);
    const both = new Float32Array(quiet.length + loud.length);
    both.set(quiet, 0);
    both.set(loud, quiet.length);
    const a = analyzeAudio(both, SR);
    const loudOnly = estimateEditLoudness(a.loudnessPower, a.hopS, [{ start: 4, end: 8 }], null);
    const quietOnly = estimateEditLoudness(a.loudnessPower, a.hopS, [{ start: 0, end: 4 }], null);
    near(loudOnly! - quietOnly!, 20, 0.2, "cutting the loud half changes the estimate by 20 dB");
    const halved = composeGainCurve({
      leveling: null,
      regions: [{ id: 1, start: 3, end: 9, gainDb: -6.0206, muted: false }],
    });
    near(
      estimateEditLoudness(a.loudnessPower, a.hopS, [{ start: 4, end: 8 }], halved),
      loudOnly! - 6.02,
      0.05,
      "a -6 dB region lowers the estimate by 6 dB"
    );
  }

  // Leveling lifts a quiet phrase toward the others, and lowers a loud one.
  {
    const { samples, words } = phrases([0, 0, -10, -10, 0, 0, 6, 0, 0]);
    const a = analyzeAudio(samples, SR);
    const gains = levelingGains({ power: a.speechPower, hopS: a.hopS, speech: words, amount: 1 })!;
    assert(gains !== null, "leveling has speech to work with");
    const curve = { gainsDb: gains, hopS: a.hopS };
    const quietLift = levelingGainOver(curve, words[2].end - 0.4, words[3].start + 0.4);
    const loudCut = levelingGainOver(curve, words[6].start + 0.6, words[6].end - 0.6);
    const normal = levelingGainOver(curve, words[0].start, words[0].end);
    assert(quietLift - normal > 6, `quiet phrases lifted (${quietLift.toFixed(1)} vs ${normal.toFixed(1)} dB)`);
    assert(loudCut - normal < -2, `loud phrase lowered (${loudCut.toFixed(1)} vs ${normal.toFixed(1)} dB)`);
    assert(gains.every((g) => g >= LEVELER.minGainDb - 1e-6 && g <= LEVELER.maxGainDb + 1e-6), "gains within limits");

    // The amount scales it.
    const half = levelingGains({ power: a.speechPower, hopS: a.hopS, speech: words, amount: 0.5 })!;
    near(levelingGainOver({ gainsDb: half, hopS: a.hopS }, words[2].end - 0.4, words[3].start + 0.4), quietLift / 2, 0.2, "amount 0.5 halves the lift");
    assert(levelingGains({ power: a.speechPower, hopS: a.hopS, speech: words, amount: 0 }) === null, "amount 0 does nothing");

    // Passages say where and by how much.
    const passages = levelingPassages(curve);
    const lifted = passages.find((p) => p.gainDb > 0 && p.start < words[3].start && p.end > words[2].end);
    assert(lifted && lifted.gainDb > 6, `the quiet passage is reported (${JSON.stringify(passages)})`);
    assert(passages.some((p) => p.gainDb < 0), "the loud passage is reported too");

    // Without a transcript an energy gate finds the speech instead.
    const gated = levelingGains({ power: a.speechPower, hopS: a.hopS, speech: null, amount: 1 })!;
    const gatedLift = levelingGainOver({ gainsDb: gated, hopS: a.hopS }, words[2].end - 0.4, words[3].start + 0.4);
    near(gatedLift, quietLift, 1.5, "energy gate levels like the transcript does here");

    // No speech, nothing to level.
    assert(levelingGains({ power: a.speechPower, hopS: a.hopS, speech: [], amount: 1 }) === null, "no words, no leveling");
  }

  // The boost stops short of dragging room noise up: with a noise floor only
  // 30 dB under the speech, a quiet phrase is lifted at most 5 dB.
  {
    const { samples, words } = phrases([0, 0, -12, -12, 0, 0], { roomDb: -45 });
    const a = analyzeAudio(samples, SR);
    const gains = levelingGains({ power: a.speechPower, hopS: a.hopS, speech: words, amount: 1 })!;
    const max = Math.max(...gains);
    assert(max <= 8, `noisy room caps the boost (max ${max.toFixed(1)} dB)`);
    const clean = phrases([0, 0, -12, -12, 0, 0], { roomDb: -90 });
    const ca = analyzeAudio(clean.samples, SR);
    const cleanMax = Math.max(...levelingGains({ power: ca.speechPower, hopS: ca.hopS, speech: clean.words, amount: 1 })!);
    assert(cleanMax > max + 3, `a quiet room allows more (${cleanMax.toFixed(1)} vs ${max.toFixed(1)} dB)`);
  }

  // ebur128's summary: the last one wins (the wasm core prints an empty one first).
  {
    const log = [
      "[Parsed_ebur128_0] Summary:", "  Integrated loudness:", "    I:         -70.0 LUFS",
      "[Parsed_ebur128_0] Summary:", "  Integrated loudness:", "    I:         -31.4 LUFS",
      "    Threshold: -41.6 LUFS",
    ].join("\n");
    near(parseEbur128Summary(log), -31.4, 1e-9, "summary integrated loudness");
    assert(parseEbur128Summary("Summary:\n I: -inf LUFS") === null, "-inf is silence");
    // Named instances: ffmpeg 7 logs `[ebur128@name @`, ffmpeg 6.0 (Apple
    // Silicon desktop build) just `[name @`, after an empty summary first.
    const v6 = [
      "[rstrial0 @ 0x600001] Summary:", "  Integrated loudness:", "    I:         -70.0 LUFS",
      "[rstrial1 @ 0x600002] Summary:", "  Integrated loudness:", "    I:         -70.0 LUFS",
      "[rstrial0 @ 0x600003] Summary:", "  Integrated loudness:", "    I:         -27.7 LUFS",
      "  Sample peak:", "    Peak:      -34.4 dBFS",
      "[rstrial1 @ 0x600004] Summary:", "  Integrated loudness:", "    I:         -25.7 LUFS",
    ].join("\n");
    near(readEbur128(v6, trialInstance(0)).lufs, -27.7, 1e-9, "6.0-style trial 0");
    near(readEbur128(v6, trialInstance(0)).peakDb!, -34.4, 1e-9, "6.0-style peak, from its own block");
    near(readEbur128(v6, trialInstance(1)).lufs, -25.7, 1e-9, "6.0-style trial 1");
    const v7 = "[ebur128@rsmeasure @ 0x7f] Summary:\n    I:  -31.0 LUFS\n  Sample peak:\n    Peak: -12.0 dBFS";
    const r7 = readEbur128(v7, MEASURE_INSTANCE);
    assert(r7.lufs === -31 && r7.peakDb === -12, `7.x-style ${JSON.stringify(r7)}`);
    assert(readEbur128(v6, MEASURE_INSTANCE).lufs === null, "another instance's summary isn't read");
    assert(parseEbur128Summary("Summary:\n I: -70.0 LUFS") === null, "the gate floor is silence");
    assert(parseEbur128Summary("no summary") === null, "missing summary");
    near(loudnessGainDb(-31.4, -16), 15.4, 1e-9, "gain to target");
    assert(loudnessGainDb(-60, -14) === MAX_LOUDNESS_GAIN_DB, "gain is capped");
    assert(loudnessGainDb(null, -16) === 0, "nothing measured, no gain");
  }

  // Suggestions: only for what's off, and only when it would matter.
  {
    const quiet = [{ start: 12, end: 15, gainDb: 9.4 }, { start: 30, end: 31, gainDb: 5 }, { start: 40, end: 42, gainDb: 2.5 }];
    const s = audioSuggestions({
      settings: DEFAULT_AUDIO_SETTINGS,
      mediaKind: "audio",
      fullLevelingPassages: quiet,
      estimateLufs: -31.2,
    });
    const level = s.find((x) => x.kind === "level-voice");
    assert(level?.kind === "level-voice" && level.quietPassages === 2 && level.quietestDb === 9 && level.quietestAt === 12 && level.quietestEnd === 15, `level suggestion ${JSON.stringify(level)}`);
    const target = s.find((x) => x.kind === "loudness-target");
    assert(target?.kind === "loudness-target" && target.target === "podcast" && target.changeDb === 15.2, `target suggestion ${JSON.stringify(target)}`);
    assert(recommendedLoudnessTarget("video") === "streaming", "video suggests streaming loudness");
    const done = audioSuggestions({
      settings: { leveling: { enabled: true, amount: 0.8 }, loudnessTarget: "podcast", cleanup: DEFAULT_CLEANUP_SETTINGS },
      mediaKind: "audio",
      fullLevelingPassages: quiet,
      estimateLufs: -31.2,
    });
    assert(done.length === 0, "nothing to suggest once both are on");
    const fine = audioSuggestions({
      settings: DEFAULT_AUDIO_SETTINGS,
      mediaKind: "video",
      fullLevelingPassages: [{ start: 1, end: 2, gainDb: 2 }],
      estimateLufs: -15,
    });
    assert(fine.length === 0, "an even recording near the target gets no suggestions");
  }

  // Settings from storage: lenient.
  {
    const n = normalizeAudioSettings({ leveling: { enabled: true, amount: 3 }, loudnessTarget: "cinema" });
    assert(n.leveling.enabled && n.leveling.amount === 1 && n.loudnessTarget === "off", `normalised ${JSON.stringify(n)}`);
    assert(normalizeAudioSettings(undefined) === DEFAULT_AUDIO_SETTINGS, "older projects get the defaults");
  }

  console.log("ALL AUDIO LEVELING TESTS PASSED");
}

main();
