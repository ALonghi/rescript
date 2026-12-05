/**
 * The timeline's waveform, drawn as you'll hear it. Each column's peak is
 * multiplied by the gain curve preview and export apply (voice leveling ×
 * volume × mutes), and where that differs from the recording the difference
 * shows:
 * - louder: the waveform grows past the recording, the extra in a deeper
 *   tone around the recording's own shape;
 * - quieter: it shrinks, the recording left as a grey outline around it;
 * - muted: a flat line inside that outline;
 * - leveled: quiet phrases grow and loud ones shrink, so the shape evens out.
 * Cut audio is drawn as recorded, in the cut colour. Without a curve
 * (nothing changed, or the changes are hidden) it's the recording throughout.
 *
 * Peaks are shown on a gently compressing scale fitted to the recording
 * (tanh of the peak over a robust loud level), so a quiet recording fills
 * the track and a boost can't spill out of it. That level comes from the
 * recording alone, so edits never rescale what's already there.
 *
 * The decisions are plain functions that tests call: the scale, and which
 * bars a column draws in which layer. `paintHeardWaveform` only fills what
 * `traceHeardWaveform` lays out.
 */
import { gainSampler, type GainCurve } from "@/lib/audio/envelope";
import type { TrackClock } from "@/lib/clocks";
import type { TimeRange } from "@/lib/types";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { peakBetween, type WaveformPeaks } from "@/lib/waveform";

/** Share of the band a full-scale signal fills, leaving a margin. */
export const WAVE_FILL = 0.9;
/** Where the recording's loud level lands, as a share of the full-scale height. */
export const REFERENCE_FILL = 0.62;
const K = Math.atanh(REFERENCE_FILL);
/** Gains closer to 1 than this (about ±0.75 dB) are drawn as recorded. */
const SAME_LO = 0.917;
const SAME_HI = 1.09;

/**
 * The layers a column's bars go in, painted in this order:
 * - `ghost`: the recording, where you'll hear less of it;
 * - `added`: what you'll hear beyond the recording;
 * - `core`: what you'll hear of the recording;
 * - `cut`: cut audio, as recorded.
 */
export type WaveLayer = "ghost" | "added" | "core" | "cut";
const LAYERS: readonly WaveLayer[] = ["ghost", "added", "core", "cut"];

/** Each layer's colour, light and dark. The legend draws its swatches in these too. */
export const WAVE_COLORS: Record<"light" | "dark", Record<WaveLayer, string>> = {
  light: { ghost: "rgba(113, 113, 122, 0.28)", added: "#4338ca", core: "#818cf8", cut: "#fca5a5" },
  dark: { ghost: "rgba(161, 161, 170, 0.26)", added: "#c7d2fe", core: "#818cf8", cut: "#f87171" },
};

/**
 * A robust loud level of the recording, as a 0–1 amplitude: the 99.9th
 * percentile of its envelope over everything above near-silence, so a few
 * clicks don't set it. One pass over the (byte-quantised) envelope, counted
 * in a 128-step histogram. 1 for a silent recording.
 */
export function displayReference(waveform: WaveformPeaks): number {
  const hist = new Uint32Array(128);
  const { min, max } = waveform;
  for (let i = 0; i < min.length; i++) {
    hist[Math.min(127, Math.max(-min[i], max[i]))]++;
  }
  let total = 0;
  for (let a = 2; a < 128; a++) total += hist[a];
  if (total === 0) return 1;
  const want = total * 0.999;
  let seen = 0;
  for (let a = 2; a < 128; a++) {
    seen += hist[a];
    if (seen >= want) return a / 127;
  }
  return 1;
}

const references = new WeakMap<WaveformPeaks, number>();

/** {@link displayReference}, worked out once per waveform: the painter asks on every frame. */
function referenceOf(waveform: WaveformPeaks): number {
  let reference = references.get(waveform);
  if (reference === undefined) {
    reference = displayReference(waveform);
    references.set(waveform, reference);
  }
  return reference;
}

/**
 * The display scale: a peak amplitude (0–1) to a bar height, for a band
 * whose full-scale bar is `fullPx` tall. The recording's loud level
 * (`reference`) lands at REFERENCE_FILL of that; louder peaks compress
 * towards the full height but never reach past it.
 */
export function waveScale(reference: number, fullPx: number): (amplitude: number) => number {
  const k = K / Math.max(1e-3, reference);
  return (amplitude) => Math.tanh(Math.max(0, amplitude) * k) * fullPx;
}

/**
 * The bars one column draws, from the recording's height there and the
 * height of what you'll hear: the recording alone where they match; where
 * you'll hear less, the recording as a ghost behind what's left; where
 * you'll hear more, the extra behind the recording. The legend's swatches
 * are drawn with this too, so they can't disagree with the track.
 */
export function columnBars(recorded: number, heard: number, bar: (layer: WaveLayer, h: number) => void): void {
  if (heard < recorded) {
    bar("ghost", recorded);
    bar("core", heard);
  } else if (heard > recorded) {
    bar("added", heard);
    bar("core", recorded);
  } else {
    bar("core", recorded);
  }
}

/** What the waveform is drawn from, and where. */
export interface HeardWaveform {
  /** The visible window: its width (px), the scale (px per second) and the scroll (px). */
  width: number;
  pps: number;
  scrollLeft: number;
  /**
   * The track's clock when insertions take room on it or speed changes it
   * (lib/clocks.ts): the columns over a pause are left empty, for its own
   * block to fill; those over a copy draw the media it plays, as heard.
   */
  clock?: TrackClock;
  duration: number;
  waveform: WaveformPeaks | null;
  /** The cut ranges, sorted. */
  cuts: readonly TimeRange[];
  /** The gain to draw with; null draws the recording. */
  curve: GainCurve | null;
  /** The band the waveform fills, top and bottom (px). */
  top: number;
  bottom: number;
}

/** Receives one bar: column `x` (1 px wide), from `y` down `h` px. */
export type BarSink = (layer: WaveLayer, x: number, y: number, h: number) => void;

/**
 * Lay the waveform out column by column, one per pixel of the window,
 * calling `bar` for each bar. Bars are centred in the band and at least
 * 1 px tall, so silence and mutes still show as a line. A column is cut
 * when its start is; it's drawn with the gain at its middle. Peaks come
 * from the precomputed min/max envelope rather than the decoded PCM (see
 * lib/waveform.ts).
 */
export function traceHeardWaveform(input: HeardWaveform, bar: BarSink): void {
  const { width, pps, scrollLeft, clock, duration, waveform, cuts, curve, top, bottom } = input;
  if (!waveform || !(pps > 0) || !(bottom > top)) return;
  const mid = (top + bottom) / 2;
  const shown = waveScale(referenceOf(waveform), (bottom - top) * WAVE_FILL);
  const gainAt = curve ? gainSampler(curve) : null;
  const samplesPerPx = VAD_SAMPLE_RATE / pps;
  let x = 0;
  const emit = (layer: WaveLayer, h: number) => {
    const height = Math.max(1, h);
    bar(layer, x, mid - height / 2, height);
  };
  let c = 0;
  for (; x < width; x++) {
    const u = (scrollLeft + x) / pps;
    if (u > (clock ? clock.length : duration)) break;
    const at = clock?.fromTrack(u);
    let t = at ? at.t : u;
    // A column covers more of the recording where it plays faster.
    let rate = clock ? clock.rates.rateAt(t) : 1;
    const fill = at?.span?.insertion.fill;
    if (at?.span) {
      if (fill?.kind !== "range") continue;
      t = fill.start + at.offset * fill.rate;
      rate = fill.rate;
    }
    const i0 = Math.floor(t * VAD_SAMPLE_RATE);
    const peak = peakBetween(waveform, i0, Math.floor(i0 + samplesPerPx * rate) + 1);
    const recorded = shown(peak);
    if (!at?.span) {
      while (c < cuts.length && cuts[c].end <= t) c++;
      if (c < cuts.length && t >= cuts[c].start) {
        emit("cut", recorded);
        continue;
      }
    }
    const g = gainAt ? gainAt(t + (0.5 * rate) / pps) : 1;
    columnBars(recorded, g > SAME_LO && g < SAME_HI ? recorded : shown(peak * g), emit);
  }
}

/** Paint the waveform as heard (see {@link traceHeardWaveform}) on a context scaled to CSS pixels. */
export function paintHeardWaveform(ctx: CanvasRenderingContext2D, input: HeardWaveform & { dark: boolean }): void {
  const paths: Record<WaveLayer, Path2D> = {
    ghost: new Path2D(),
    added: new Path2D(),
    core: new Path2D(),
    cut: new Path2D(),
  };
  traceHeardWaveform(input, (layer, x, y, h) => paths[layer].rect(x, y, 1, h));
  const colors = WAVE_COLORS[input.dark ? "dark" : "light"];
  for (const layer of LAYERS) {
    ctx.fillStyle = colors[layer];
    ctx.fill(paths[layer]);
  }
}
