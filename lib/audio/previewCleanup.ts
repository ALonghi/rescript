"use client";

/**
 * Clean-up in preview playback, on top of the gain-curve graph
 * (lib/audio/previewGain.ts):
 *
 *   media element ─┐ (silenced, still pulled, while a render stands in)
 *   clean-up render (hidden <audio>) ─┴─ gain curve ─┐
 *   room-tone loop ─ room-tone curve ─────────────────┼─ limiter ─ speakers
 *   1 kHz oscillator ─ bleep curve ───────────────────┘
 *
 * The clean-up render (lib/audio/previewRender.ts) plays in a hidden audio
 * element slaved to the media element: it follows play, pause, speed and
 * every seek (cut skips are seeks), and small drift is pulled in by nudging
 * its speed rather than seeking, which would click. Room tone and the bleep
 * are mixed after the gain curve, as in the export, each scheduled by the
 * same function as the gain curve so cut skips and speed treat them alike.
 *
 * The renders are set from useCleanupPreview; the media element's tick
 * (hooks/usePreviewAudio.ts) calls {@link tickCleanupPreview} every frame.
 */
import { attachPreviewGraph, schedulePreviewGain, type PreviewFrame, type PreviewGraph } from "./previewGain";
import type { GainCurve } from "./envelope";
import { BLEEP_HZ, type FillCurves } from "./muteFill";

/** Drift (seconds) the render is allowed before its speed is nudged… */
const NUDGE_DRIFT_S = 0.012;
/** …and before it's re-seeked outright (a cut skip or a seek). */
const SEEK_DRIFT_S = 0.08;
/** The most the render's speed is nudged, as a fraction. */
const MAX_NUDGE = 0.04;

const SILENT: GainCurve = { times: [0], gains: [0] };

interface Playback {
  shadow: HTMLAudioElement;
  shadowSource: MediaElementAudioSourceNode;
  /**
   * Where the media's own audio goes while the render stands in: silenced,
   * but still pulled. A media element source with nothing downstream stalls
   * the element (Chromium: its clock stops), and the video and the playhead
   * follow that element.
   */
  mediaSink: GainNode;
  /** The render the shadow element plays, or null when the media plays itself. */
  url: string | null;
  /** The shadow is loaded and wired in place of the media element. */
  live: boolean;
  roomToneGain: GainNode;
  roomToneSource: AudioBufferSourceNode | null;
  roomToneBuffer: AudioBuffer | null;
  bleepGain: GainNode;
  bleep: OscillatorNode | null;
}

const playbacks = new WeakMap<HTMLMediaElement, Playback>();

let trackUrl: string | null = null;
let roomToneWav: Blob | null = null;
let roomToneDecoded: { from: Blob; buffer: AudioBuffer } | null = null;
let decoding: Blob | null = null;

/** The clean-up render playback should use (a blob URL), or null for the media's own audio. */
export function setPreviewCleanupTrack(url: string | null): void {
  trackUrl = url;
}

/** The room-tone cycle to loop under mutes (a WAV), or null. */
export function setPreviewRoomTone(wav: Blob | null): void {
  roomToneWav = wav;
}

/** Whether clean-up needs the Web Audio graph: a render to play, or mutes to fill. */
export function cleanupPreviewActive(curves: FillCurves): boolean {
  return trackUrl !== null || curves.roomTone !== null || curves.bleep !== null;
}

function playbackFor(el: HTMLMediaElement, graph: PreviewGraph): Playback {
  let p = playbacks.get(el);
  if (p) return p;
  const { ctx } = graph;
  const shadow = document.createElement("audio");
  shadow.preload = "auto";
  const shadowSource = ctx.createMediaElementSource(shadow);
  const mediaSink = ctx.createGain();
  mediaSink.gain.value = 0;
  mediaSink.connect(ctx.destination);
  // Mixed in after the gain curve and limited with it, as in the export.
  const roomToneGain = ctx.createGain();
  roomToneGain.gain.value = 0;
  roomToneGain.connect(graph.output);
  const bleepGain = ctx.createGain();
  bleepGain.gain.value = 0;
  bleepGain.connect(graph.output);
  p = {
    shadow, shadowSource, mediaSink, url: null, live: false,
    roomToneGain, roomToneSource: null, roomToneBuffer: null,
    bleepGain, bleep: null,
  };
  playbacks.set(el, p);
  return p;
}

/** Swap the media's own audio and the render in the gain graph. */
function wire(p: Playback, graph: PreviewGraph, live: boolean): void {
  if (p.live === live) return;
  graph.source.disconnect();
  if (live) {
    graph.source.connect(p.mediaSink);
    p.shadowSource.connect(graph.gain);
  } else {
    p.shadowSource.disconnect();
    graph.source.connect(graph.gain);
  }
  p.live = live;
}

/** Point the hidden element at the current render (or clear it), so it loads before it's needed. */
function loadTrack(p: Playback, graph: PreviewGraph): void {
  if (p.url !== trackUrl) {
    p.url = trackUrl;
    if (trackUrl) {
      // Keep the media's own audio until the render can play in its place.
      p.shadow.src = trackUrl;
      p.shadow.load();
    } else {
      wire(p, graph, false);
      p.shadow.pause();
      p.shadow.removeAttribute("src");
      p.shadow.load();
    }
  }
}

/**
 * Build `el`'s graph and start loading the current render now, rather than
 * on the next play: otherwise the first second of that play is the
 * unprocessed recording while the render loads. Safe before any user
 * gesture — the context then starts suspended, and the media's `play`
 * resumes it.
 */
export function prepareCleanupPreview(el: HTMLMediaElement): void {
  const graph = attachPreviewGraph(el);
  if (graph) loadTrack(playbackFor(el, graph), graph);
}

function syncTrack(el: HTMLMediaElement, p: Playback, graph: PreviewGraph, frame: PreviewFrame): void {
  loadTrack(p, graph);
  if (!p.url) return;
  const ready = p.shadow.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  if (!ready) return;
  wire(p, graph, true);
  const s = p.shadow;
  s.preservesPitch = el.preservesPitch;
  const drift = s.currentTime - frame.t;
  if (!frame.playing) {
    if (!s.paused) s.pause();
    if (Math.abs(drift) > 0.005) s.currentTime = frame.t;
    s.playbackRate = frame.rate;
    return;
  }
  if (s.paused || frame.jumped || Math.abs(drift) > SEEK_DRIFT_S * Math.max(1, frame.rate)) {
    s.currentTime = el.currentTime;
    s.playbackRate = frame.rate;
    if (s.paused) void s.play().catch(() => {});
    return;
  }
  const nudge = Math.abs(drift) > NUDGE_DRIFT_S ? Math.max(-MAX_NUDGE, Math.min(MAX_NUDGE, -drift * 2)) : 0;
  const rate = frame.rate * (1 + nudge);
  if (Math.abs(s.playbackRate - rate) > 1e-3) s.playbackRate = rate;
}

function syncRoomTone(p: Playback, graph: PreviewGraph): void {
  if (roomToneWav && roomToneDecoded?.from !== roomToneWav && decoding !== roomToneWav) {
    const wav = roomToneWav;
    decoding = wav;
    void wav
      .arrayBuffer()
      .then((bytes) => graph.ctx.decodeAudioData(bytes))
      .then((buffer) => {
        if (roomToneWav === wav) roomToneDecoded = { from: wav, buffer };
      })
      .catch((err) => console.warn("Room tone preview unavailable.", err))
      .finally(() => {
        if (decoding === wav) decoding = null;
      });
  }
  const buffer = roomToneWav && roomToneDecoded?.from === roomToneWav ? roomToneDecoded.buffer : null;
  if (buffer === p.roomToneBuffer) return;
  p.roomToneSource?.stop();
  p.roomToneSource?.disconnect();
  p.roomToneSource = null;
  p.roomToneBuffer = buffer;
  if (buffer) {
    const src = graph.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.connect(p.roomToneGain);
    src.start();
    p.roomToneSource = src;
  }
}

/** Schedule a fill's level: its curve while playing, silence while paused. */
function scheduleFill(graph: PreviewGraph, gain: GainNode, curve: GainCurve | null, frame: PreviewFrame): void {
  if (!frame.playing || !curve) {
    gain.gain.cancelScheduledValues(graph.ctx.currentTime);
    gain.gain.setValueAtTime(0, graph.ctx.currentTime);
    return;
  }
  schedulePreviewGain({ ...graph, gain }, curve ?? SILENT, frame);
}

/**
 * Per frame, from the media element's tick: keep the render in step with the
 * media and schedule the room tone and bleep levels.
 */
export function tickCleanupPreview(
  el: HTMLMediaElement,
  graph: PreviewGraph,
  frame: PreviewFrame,
  curves: FillCurves
): void {
  const p = playbackFor(el, graph);
  syncTrack(el, p, graph, frame);
  syncRoomTone(p, graph);
  if (curves.bleep && !p.bleep) {
    const osc = graph.ctx.createOscillator();
    osc.frequency.value = BLEEP_HZ;
    osc.connect(p.bleepGain);
    osc.start();
    p.bleep = osc;
  }
  scheduleFill(graph, p.roomToneGain, p.roomToneBuffer ? curves.roomTone : null, frame);
  scheduleFill(graph, p.bleepGain, curves.bleep, frame);
}

// DevTools / Playwright: inspect the clean-up playback, as lib/store.ts exposes the store.
if (typeof window !== "undefined" && process.env.NODE_ENV === "development") {
  (window as unknown as { __rescriptCleanupPreview?: object }).__rescriptCleanupPreview = {
    track: () => trackUrl,
    roomTone: () => roomToneWav,
    playback: (el: HTMLMediaElement) => {
      const p = playbacks.get(el);
      return p && {
        live: p.live,
        drift: p.shadow.currentTime - el.currentTime,
        paused: p.shadow.paused,
        rate: p.shadow.playbackRate,
        roomTone: p.roomToneBuffer?.duration ?? null,
        bleep: p.bleep !== null,
      };
    },
  };
}
