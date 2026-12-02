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
 *   from the element's `play` event, which follows the click or key press
 *   that started playback.
 * - Playback skips cuts by seeking and runs at any speed. Gain is scheduled
 *   a little ahead (in media time ÷ playback rate), dipped to silence just
 *   before a cut and ramped back up after the jump, which is the preview's
 *   version of the export's micro-fades.
 */
import { gainSampler, pointsBetween, type GainCurve } from "./envelope";

interface PreviewGraph {
  ctx: AudioContext;
  gain: GainNode;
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
    source.connect(gain).connect(ctx.destination);
    const graph = { ctx, gain };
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

/** Start (or restart) the audio context; call from a user-initiated `play`. */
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
