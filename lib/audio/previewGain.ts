"use client";

/**
 * Preview playback through the gain curve: the media element feeds a Web
 * Audio gain node whose value follows the same curve the export multiplies
 * the source by (lib/audio/envelope.ts).
 *
 * The traps this hides:
 * - An element can be given a `MediaElementAudioSourceNode` only once, and
 *   from then on it plays only through the graph. So the graph is built per
 *   element, lazily — only once the curve does something — and never torn
 *   down; with nothing to apply the gain just sits at 1.
 * - An `AudioContext` created before a user gesture starts suspended, and a
 *   suspended graph would silence the element. The graph is built and resumed
 *   where playback starts, inside the click or key press that starts it (a
 *   pause too, which never plays the element), and on the element's `play`
 *   event (hooks/usePreviewAudio.ts).
 * - Playback skips cuts by seeking and runs at any speed. Gain is scheduled
 *   a little ahead (in media time ÷ playback rate), dipped to silence just
 *   before a cut and ramped back up after the jump, which is the preview's
 *   version of the export's micro-fades.
 * - A boosted selection would clip the output, where the export's limiter
 *   catches it. A `DynamicsCompressorNode` set up as a limiter stands in for
 *   it. Web Audio adds automatic make-up gain to every compressor, so a gain
 *   node after it takes that back off: below the ceiling the preview plays at
 *   exactly the curve's level.
 */
import { gainSampler, pointsBetween, type GainCurve } from "./envelope";

export interface PreviewGraph {
  ctx: AudioContext;
  /** Follows the gain curve. */
  gain: GainNode;
  limiter: DynamicsCompressorNode;
  /** The graph's last node, connected to the destination. */
  output: GainNode;
  /** The element's own audio (a clean-up render can stand in for it: lib/audio/previewCleanup.ts). */
  source: MediaElementAudioSourceNode;
}

/** The preview limiter: a hard knee just under full scale, like the export's. */
export const PREVIEW_LIMITER = { thresholdDb: -1.5, ratio: 20, attackS: 0.001, releaseS: 0.1 };

/**
 * The make-up gain Web Audio's compressor applies on its own, in dB. Per the
 * spec (and Blink's kernel): `(1 / curve(1.0)) ^ 0.6`, where with a hard knee
 * curve(0 dBFS) = threshold × (1 − 1/ratio).
 */
export function compressorMakeupDb(thresholdDb: number, ratio: number): number {
  return -0.6 * thresholdDb * (1 - 1 / ratio);
}

const graphs = new WeakMap<HTMLMediaElement, PreviewGraph>();
let sharedContext: AudioContext | null = null;

/** How far ahead gain is scheduled, in seconds of real time. */
const LOOKAHEAD_S = 0.06;
/** Fade at a cut skip, as in the export. */
const SKIP_FADE_S = 0.006;

/** The element's graph, building it on first use. Null when Web Audio isn't available. */
export function attachPreviewGraph(el: HTMLMediaElement): PreviewGraph | null {
  const existing = graphs.get(el);
  if (existing) return existing;
  if (typeof window === "undefined" || typeof window.AudioContext !== "function") return null;
  try {
    const ctx = (sharedContext ??= new AudioContext({ latencyHint: "playback" }));
    const source = ctx.createMediaElementSource(el);
    const gain = ctx.createGain();
    const limiter = ctx.createDynamicsCompressor();
    const { thresholdDb, ratio, attackS, releaseS } = PREVIEW_LIMITER;
    limiter.threshold.value = thresholdDb;
    limiter.knee.value = 0;
    limiter.ratio.value = ratio;
    limiter.attack.value = attackS;
    limiter.release.value = releaseS;
    const output = ctx.createGain();
    output.gain.value = Math.pow(10, -compressorMakeupDb(thresholdDb, ratio) / 20);
    source.connect(gain).connect(limiter).connect(output).connect(ctx.destination);
    const graph = { ctx, gain, limiter, output, source };
    graphs.set(el, graph);
    return graph;
  } catch (err) {
    console.warn("Preview gain unavailable; playing the media unprocessed.", err);
    return null;
  }
}

export function previewGraphFor(el: HTMLMediaElement): PreviewGraph | null {
  return graphs.get(el) ?? null;
}

/** Start (or restart) the audio context; call where playback starts, inside the user's gesture. */
export function resumePreviewAudio(): void {
  if (sharedContext && sharedContext.state !== "running") void sharedContext.resume();
}

export interface PreviewFrame {
  /** The element's current time, in media seconds. */
  t: number;
  rate: number;
  playing: boolean;
  /** Where the kept range playing now ends, if a cut follows it. */
  cutAt: number | null;
  /** The playhead is inside a cut, about to be skipped: stay silent. */
  inCut: boolean;
  /** Playback just jumped (a cut skip or a seek): fade in from silence. */
  jumped: boolean;
  /**
   * Playing a pause the edit adds (the element held on its frame): the room
   * tone's level through it (0 for silence), and when it ends, where it fades
   * out: in `endsIn` seconds of real time, at `endsAt` by the player's clock
   * (performance.now() ms; the same on every tick through the pause). Absent
   * otherwise.
   */
  hold?: { tone: number; endsIn: number; endsAt: number };
}

/**
 * Schedule the gain for the next {@link LOOKAHEAD_S}. Called every frame;
 * each call replaces what the previous one scheduled.
 */
export function schedulePreviewGain(
  graph: PreviewGraph,
  curve: GainCurve | null,
  { t, rate, playing, cutAt, inCut, jumped }: PreviewFrame
): void {
  const param = graph.gain.gain;
  const now = graph.ctx.currentTime;
  const at = curve ? gainSampler(curve) : () => 1;
  param.cancelScheduledValues(now);
  if (!playing || rate <= 0) {
    param.setValueAtTime(at(t), now);
    return;
  }
  if (inCut) {
    param.setValueAtTime(0, now);
    return;
  }
  param.setValueAtTime(jumped ? 0 : param.value, now);
  const toCtx = (mediaT: number) => now + (mediaT - t) / rate;
  const horizon = t + LOOKAHEAD_S * rate;
  const catchUp = t + SKIP_FADE_S * rate;
  param.linearRampToValueAtTime(at(catchUp), toCtx(catchUp));
  const fadeOutStart = cutAt !== null ? cutAt - SKIP_FADE_S * rate : Infinity;
  const end = Math.min(horizon, fadeOutStart);
  if (curve) {
    for (const i of pointsBetween(curve, catchUp, end)) {
      param.linearRampToValueAtTime(curve.gains[i], toCtx(curve.times[i]));
    }
  }
  if (cutAt !== null && fadeOutStart <= horizon && fadeOutStart > catchUp) {
    param.linearRampToValueAtTime(at(fadeOutStart), toCtx(fadeOutStart));
    param.linearRampToValueAtTime(0, toCtx(cutAt));
  } else if (end > catchUp) {
    param.linearRampToValueAtTime(at(end), toCtx(end));
  }
}
