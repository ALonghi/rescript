"use client";

/**
 * Clean-up in preview playback, on top of the gain-curve graph
 * (lib/audio/previewGain.ts):
 *
 *   media element ──────── level ─┐
 *   clean-up render ────── level ─┼─ gain curve ─┐
 *   render of a window ─── level ─┘              │
 *   room-tone loop ─ room-tone curve ────────────┼─ limiter ─ speakers
 *   1 kHz oscillator ─ bleep curve ──────────────┘
 *
 * The clean-up renders (lib/audio/previewRender.ts) play in hidden audio
 * elements slaved to the media element: they follow play, pause, speed and
 * every seek (cut skips are seeks), and small drift is pulled in by nudging
 * their speed rather than seeking, which would click. Two can be loaded:
 * the whole recording, and a short window of it around the playhead, which
 * renders in a second or two and so is heard long before the whole one is
 * ready (after opening a project, or after a change of settings). Inside the
 * window its render plays; outside it, the whole-recording render (the
 * previous settings', until the new one is ready) or the media's own audio.
 *
 * All three sources stay connected and playing; which one is heard is just
 * their levels, crossfaded over a few milliseconds. That's also what keeps
 * the silent ones running: a media element source with nothing downstream
 * stalls its element (Chromium: its clock stops), and the video and the
 * playhead follow the media element.
 *
 * Room tone and the bleep are mixed after the gain curve, as in the export,
 * each scheduled by the same function as the gain curve so cut skips and
 * speed treat them alike. Through a pause the edit adds, room tone plays at
 * the pause's level instead, faded in and out at its edges as the export
 * fades it; and a fill that stops (playback paused, a pause over) ramps down.
 *
 * The renders are set from useCleanupPreview; the media element's tick
 * (hooks/usePreviewAudio.ts) calls {@link tickCleanupPreview} after each of
 * the player's ticks: every frame, and on its timer in a hidden tab.
 */
import { attachPreviewGraph, schedulePreviewGain, type PreviewFrame, type PreviewGraph } from "./previewGain";
import type { GainCurve } from "./envelope";
import { BLEEP_HZ, type FillCurves } from "./muteFill";
import { wakeAfter } from "../wakeTimer";

/** Drift (seconds) a render is allowed before its speed is nudged… */
const NUDGE_DRIFT_S = 0.012;
/** …and before it's re-seeked outright (a cut skip or a seek). */
const SEEK_DRIFT_S = 0.08;
/** The most a render's speed is nudged, as a fraction. */
const MAX_NUDGE = 0.04;
/** Crossfade between sources, seconds: short enough to pass unnoticed, long enough not to click. */
const CROSSFADE_S = 0.015;
/** Leave a window this long before its end, so the switch never meets its last frames. */
const WINDOW_EDGE_S = 0.1;
/**
 * Seeking a render isn't instant (up to ~0.1 s for a long WAV), and a
 * render re-seeked to where the media is *now* arrives behind it — every
 * time, if a seek takes longer than a frame. So it's seeked ahead by about
 * its last seek's time and started when the media gets there.
 */
const INITIAL_LEAD_S = 0.2;
const MIN_LEAD_S = 0.03;
const MAX_LEAD_S = 1.5;
/** How long a heard render may be out of step (seeking) before the media's own audio takes over. */
const STEP_GRACE_S = 0.25;
/** A seek landing up to this far behind the media still starts there; the rest is nudged out. */
const START_TOLERANCE_S = 0.03;

/** A rendered stretch of the recording, in media time; the whole one ends at Infinity. */
export interface RenderedSpan {
  url: string;
  start: number;
  end: number;
}

type SourceName = "media" | "full" | "window";

interface Shadow {
  el: HTMLAudioElement;
  level: GainNode;
  span: RenderedSpan | null;
  /** Loaded far enough to play since its last change of render. */
  loaded: boolean;
  /** The media element it follows. */
  media: HTMLMediaElement;
  /**
   * How far ahead of the media to seek it, seconds: its last seek's time,
   * with a margin. It then waits there for the media to arrive.
   */
  leadS: number;
  /** When the seek under way started (performance.now()), 0 for none. */
  seekStarted: number;
  /** Cancels the timer starting it as the media arrives; null for none. */
  startTimer: (() => void) | null;
  /** Since when (audio clock) it's been out of step with the media, or null. */
  outOfStepSince: number | null;
}

interface Playback {
  mediaLevel: GainNode;
  full: Shadow;
  window: Shadow;
  /** The source heard now. */
  heard: SourceName;
  roomToneGain: GainNode;
  roomToneSource: AudioBufferSourceNode | null;
  roomToneBuffer: AudioBuffer | null;
  /** Where the pause playing ends on the audio clock, pinned ({@link holdEnd}); null out of one. */
  holdEnd: HoldEnd | null;
  bleepGain: GainNode;
  bleep: OscillatorNode | null;
}

const playbacks = new WeakMap<HTMLMediaElement, Playback>();

let fullTrack: RenderedSpan | null = null;
let windowTrack: RenderedSpan | null = null;
let roomToneWav: Blob | null = null;
let roomToneDecoded: { from: Blob; buffer: AudioBuffer } | null = null;
let decoding: Blob | null = null;

/** The clean-up render of the whole recording (a blob URL), or null for none. */
export function setPreviewCleanupTrack(url: string | null): void {
  fullTrack = url ? { url, start: 0, end: Infinity } : null;
}

/** A render of a window of the recording, heard inside it in place of the whole one; null for none. */
export function setPreviewCleanupWindow(span: RenderedSpan | null): void {
  windowTrack = span;
}

/** The room-tone cycle to loop under mutes (a WAV), or null. */
export function setPreviewRoomTone(wav: Blob | null): void {
  roomToneWav = wav;
}

/** Whether clean-up needs the Web Audio graph: a render to play, or mutes (or pauses) to fill. */
export function cleanupPreviewActive(curves: FillCurves, pauses = false): boolean {
  return fullTrack !== null || windowTrack !== null || curves.roomTone !== null || curves.bleep !== null || pauses;
}

function shadowFor(ctx: AudioContext, into: AudioNode, media: HTMLMediaElement): Shadow {
  const el = document.createElement("audio");
  el.preload = "auto";
  const level = ctx.createGain();
  level.gain.value = 0;
  ctx.createMediaElementSource(el).connect(level).connect(into);
  const sh: Shadow = {
    el, level, span: null, loaded: false, media,
    leadS: INITIAL_LEAD_S, seekStarted: 0, startTimer: null, outOfStepSince: null,
  };
  el.addEventListener("seeked", () => landed(sh));
  return sh;
}

function cancelStart(sh: Shadow): void {
  sh.startTimer?.();
  sh.startTimer = null;
}

/**
 * Start `sh` in `wait` seconds, when the media reaches where it's parked.
 * A timer rather than the next frames, which can be far enough apart (a busy
 * tab) to miss the moment every time, or stop (a hidden one); and a worker's
 * timer (lib/wakeTimer.ts), as the player's, since a hidden tab holds the
 * page's own back to about once a second — a render starting that late after
 * a pause never catches up.
 */
function startIn(sh: Shadow, wait: number): void {
  cancelStart(sh);
  const go = () => {
    sh.startTimer = null;
    if (sh.media.paused) return;
    sh.el.playbackRate = sh.media.playbackRate;
    void sh.el.play().catch(() => {});
  };
  if (wait <= 0) go();
  else sh.startTimer = wakeAfter(wait * 1000, go);
}

/** A seek ahead has landed: learn how long it took, and start when the media gets here. */
function landed(sh: Shadow): void {
  if (!sh.seekStarted) return;
  const took = (performance.now() - sh.seekStarted) / 1000;
  sh.seekStarted = 0;
  sh.leadS = Math.max(MIN_LEAD_S, Math.min(MAX_LEAD_S, took * 1.5));
  if (!sh.span || sh.media.paused) return;
  const rate = Math.max(0.01, sh.media.playbackRate);
  const wait = (sh.el.currentTime + sh.span.start - sh.media.currentTime) / rate;
  // Already passed: the next frame seeks again, further ahead.
  if (wait >= -START_TOLERANCE_S) startIn(sh, wait);
}

function playbackFor(el: HTMLMediaElement, graph: PreviewGraph): Playback {
  let p = playbacks.get(el);
  if (p) return p;
  const { ctx } = graph;
  // The media's own audio reaches the gain curve through a level of its own.
  const mediaLevel = ctx.createGain();
  graph.source.disconnect();
  graph.source.connect(mediaLevel).connect(graph.gain);
  // Mixed in after the gain curve and limited with it, as in the export.
  const roomToneGain = ctx.createGain();
  roomToneGain.gain.value = 0;
  roomToneGain.connect(graph.output);
  const bleepGain = ctx.createGain();
  bleepGain.gain.value = 0;
  bleepGain.connect(graph.output);
  p = {
    mediaLevel,
    full: shadowFor(ctx, graph.gain, el),
    window: shadowFor(ctx, graph.gain, el),
    heard: "media",
    roomToneGain, roomToneSource: null, roomToneBuffer: null, holdEnd: null,
    bleepGain, bleep: null,
  };
  playbacks.set(el, p);
  return p;
}

/** Point a hidden element at its render (or clear it), so it loads before it's needed. */
function load(sh: Shadow, span: RenderedSpan | null): void {
  if (sh.span?.url === span?.url) {
    sh.span = span;
    return;
  }
  sh.span = span;
  sh.loaded = false;
  sh.seekStarted = 0;
  cancelStart(sh);
  if (span) {
    sh.el.src = span.url;
    sh.el.load();
  } else {
    sh.el.pause();
    sh.el.removeAttribute("src");
    sh.el.load();
  }
}

/**
 * Build `el`'s graph and start loading the current renders now, rather than
 * on the next play: otherwise the first second of that play is the
 * unprocessed recording while they load. Safe before any user gesture — the
 * context then starts suspended, and playback starting resumes it.
 */
export function prepareCleanupPreview(el: HTMLMediaElement): void {
  const graph = attachPreviewGraph(el);
  if (!graph) return;
  const p = playbackFor(el, graph);
  load(p.full, fullTrack);
  load(p.window, windowTrack);
}

/** Whether `t` is inside the window, clear of its end. */
function covers(span: RenderedSpan | null, t: number): boolean {
  return !!span && t >= span.start && t < span.end - WINDOW_EDGE_S;
}

/**
 * Keep a hidden element in step with the media at media time `t`; returns
 * whether it's playing in step (so switching to it won't be heard).
 */
function follow(sh: Shadow, el: HTMLMediaElement, frame: PreviewFrame): boolean {
  const span = sh.span;
  if (!span) return false;
  if (!sh.loaded) sh.loaded = sh.el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  if (!sh.loaded) return false;
  const s = sh.el;
  const length = span.end - span.start;
  const at = Math.max(0, Math.min(length, frame.t - span.start));
  const inside = frame.t >= span.start && frame.t < span.end;
  s.preservesPitch = el.preservesPitch;
  if (!frame.playing || !inside) {
    // Paused, or waiting outside its window: parked where playback will meet it.
    cancelStart(sh);
    if (!s.paused) s.pause();
    if (Math.abs(s.currentTime - at) > 0.005) s.currentTime = at;
    s.playbackRate = frame.rate;
    return !frame.playing;
  }
  if (s.seeking) return false;
  const rate = Math.max(0.01, frame.rate);
  const drift = s.currentTime - at;
  const seekAhead = () => {
    cancelStart(sh);
    s.pause();
    s.playbackRate = frame.rate;
    s.currentTime = Math.min(length, at + sh.leadS * rate);
    sh.seekStarted = performance.now();
  };
  if (s.paused) {
    // Parked ahead and timed to start as the media arrives…
    if (sh.startTimer) return false;
    // …or start now (or soon) if it's about there; else seek ahead again.
    if (drift > -SEEK_DRIFT_S * Math.max(1, rate) && drift < (sh.leadS + 0.25) * rate) startIn(sh, drift / rate);
    else seekAhead();
    return false;
  }
  if (frame.jumped || Math.abs(drift) > SEEK_DRIFT_S * Math.max(1, rate)) {
    seekAhead();
    return false;
  }
  const nudge = Math.abs(drift) > NUDGE_DRIFT_S ? Math.max(-MAX_NUDGE, Math.min(MAX_NUDGE, -drift * 2)) : 0;
  const nudged = frame.rate * (1 + nudge);
  if (Math.abs(s.playbackRate - nudged) > 1e-3) s.playbackRate = nudged;
  return true;
}

/**
 * Which source to hear: the window inside it, else the whole render, else
 * the media. Switching to a render waits until it's playing in step. Once
 * heard, it stays heard through a brief loss of step — its own seek at a cut
 * skip — but not a long one: past {@link STEP_GRACE_S} the media plays
 * instead, so a render that can't keep up (a busy tab) is never silence.
 */
function choose(p: Playback, t: number, inStep: Record<"full" | "window", boolean>, now: number): SourceName {
  const usable = (name: "full" | "window") => {
    const sh = p[name];
    if (inStep[name]) sh.outOfStepSince = null;
    else sh.outOfStepSince ??= now;
    return sh.loaded && (inStep[name] || (p.heard === name && now - sh.outOfStepSince! < STEP_GRACE_S));
  };
  const inWindow = covers(p.window.span, t) && usable("window");
  const full = !!p.full.span && usable("full");
  return inWindow ? "window" : full ? "full" : "media";
}

function crossfade(ctx: AudioContext, level: GainNode, on: boolean): void {
  const now = ctx.currentTime;
  level.gain.cancelScheduledValues(now);
  level.gain.setValueAtTime(level.gain.value, now);
  level.gain.linearRampToValueAtTime(on ? 1 : 0, now + CROSSFADE_S);
}

function syncTracks(el: HTMLMediaElement, p: Playback, graph: PreviewGraph, frame: PreviewFrame): void {
  load(p.full, fullTrack);
  load(p.window, windowTrack);
  const inStep = { full: follow(p.full, el, frame), window: follow(p.window, el, frame) };
  const heard = choose(p, frame.t, inStep, graph.ctx.currentTime);
  if (heard === p.heard) return;
  crossfade(graph.ctx, p.mediaLevel, heard === "media");
  crossfade(graph.ctx, p.full.level, heard === "full");
  crossfade(graph.ctx, p.window.level, heard === "window");
  p.heard = heard;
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

/**
 * How fast a fill comes up and goes when it isn't following its curve: at a
 * pause's edges (the export's fade at each end of a pause's room tone,
 * lib/audio/exportGraph.ts), and wherever playback stops.
 */
export const HOLD_RAMP_S = 0.01;
/** The shortest ramp: a level change any quicker is a step, which clicks. */
const MIN_RAMP_S = 0.002;
/**
 * The most the audio clock's steps can put a pause's end, worked out afresh,
 * off the one pinned for it: the clock moves a callback at a time (20 ms or
 * so, more at the playback latency it's asked for). Further off, the clock
 * stood still (a suspended context) and the end is pinned again.
 */
const CLOCK_SLACK_S = 0.25;

/** Where a pause's room tone ends: `at` on the audio clock, for the end at `ms` by the player's. */
export interface HoldEnd {
  ms: number;
  at: number;
}

/**
 * Where the pause playing ends on the audio clock, at `now` on it, for one
 * that ends `endsIn` seconds from now: at `endsAt` by the player's clock
 * (performance.now() ms; the same on every tick through the pause). Pinned
 * while the player's end stands: the audio clock moves in steps while the
 * player's runs on, so an end worked out afresh lands earlier on every tick
 * between two steps, and the fade before it would be cut short — a click.
 * It only moves later (to the latest of those, the one a step behind the
 * least), and not once its fade has begun. Pinned again where the end moves
 * (a seek, the speed, a loop), or the audio clock didn't.
 */
export function holdEnd(pinned: HoldEnd | null, now: number, endsIn: number, endsAt: number): HoldEnd {
  const at = now + endsIn;
  if (!pinned || Math.abs(pinned.ms - endsAt) >= 1 || Math.abs(pinned.at - at) >= CLOCK_SLACK_S) return { ms: endsAt, at };
  return at > pinned.at && now < pinned.at - HOLD_RAMP_S ? { ms: endsAt, at } : pinned;
}

/** A level to ramp to (linearly), reached at `at` on the audio clock. */
export interface LevelPoint {
  at: number;
  level: number;
}

/**
 * A fill's levels from `now` (audio-clock seconds) when it isn't following
 * its curve. Through a pause (`hold`): up to its tone over
 * {@link HOLD_RAMP_S} from wherever the level is, and down to silence over
 * the last {@link HOLD_RAMP_S} before it ends at `end` (nearer its end than
 * that: down by its end), as the export fades it. Scheduled ahead, so the
 * fade lands on the pause's end however late the next tick comes. Otherwise
 * silence, ramped to: stopped mid-pause, or a pause that's over, never steps.
 */
export function fillLevels(now: number, hold: { tone: number; end: number } | null): LevelPoint[] {
  if (!hold) return [{ at: now + HOLD_RAMP_S, level: 0 }];
  const end = Math.max(hold.end, now + MIN_RAMP_S);
  const down = end - HOLD_RAMP_S;
  if (down <= now) return [{ at: end, level: 0 }];
  const up = Math.min(now + HOLD_RAMP_S, down);
  return [{ at: up, level: hold.tone }, ...(down > up ? [{ at: down, level: hold.tone }] : []), { at: end, level: 0 }];
}

/**
 * Schedule a fill's level: its curve while playing; for room tone through a
 * pause the edit adds, the pause's; else silence (see {@link fillLevels}).
 */
function scheduleFill(
  graph: PreviewGraph,
  gain: GainNode,
  curve: GainCurve | null,
  frame: PreviewFrame,
  hold: { tone: number; end: number } | null
): void {
  if (!hold && frame.playing && curve) {
    schedulePreviewGain({ ...graph, gain }, curve, frame);
    return;
  }
  const param = gain.gain;
  const now = graph.ctx.currentTime;
  param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
  for (const { at, level } of fillLevels(now, hold)) param.linearRampToValueAtTime(level, at);
}

/**
 * Per tick, from the media element's (after each of the player's): keep the
 * renders in step with the media, pick the one to hear, and schedule the room
 * tone and bleep levels.
 */
export function tickCleanupPreview(
  el: HTMLMediaElement,
  graph: PreviewGraph,
  frame: PreviewFrame,
  curves: FillCurves
): void {
  const p = playbackFor(el, graph);
  syncTracks(el, p, graph, frame);
  syncRoomTone(p, graph);
  if (curves.bleep && !p.bleep) {
    const osc = graph.ctx.createOscillator();
    osc.frequency.value = BLEEP_HZ;
    osc.connect(p.bleepGain);
    osc.start();
    p.bleep = osc;
  }
  const pause = p.roomToneBuffer ? frame.hold : undefined;
  p.holdEnd = pause ? holdEnd(p.holdEnd, graph.ctx.currentTime, pause.endsIn, pause.endsAt) : null;
  const hold = pause && p.holdEnd ? { tone: pause.tone, end: p.holdEnd.at } : null;
  scheduleFill(graph, p.roomToneGain, p.roomToneBuffer ? curves.roomTone : null, frame, hold);
  scheduleFill(graph, p.bleepGain, curves.bleep, frame, null);
}

// DevTools / Playwright: inspect the clean-up playback, as lib/store.ts exposes the store.
if (typeof window !== "undefined" && process.env.NODE_ENV === "development") {
  (window as unknown as { __rescriptCleanupPreview?: object }).__rescriptCleanupPreview = {
    track: () => fullTrack?.url ?? null,
    window: () => windowTrack,
    roomTone: () => roomToneWav,
    playback: (el: HTMLMediaElement) => {
      const p = playbacks.get(el);
      if (!p) return undefined;
      const sh = p.heard === "window" ? p.window : p.full;
      return {
        heard: p.heard,
        live: p.heard !== "media",
        drift: sh.el.currentTime + (sh.span?.start ?? 0) - el.currentTime,
        paused: sh.el.paused,
        rate: sh.el.playbackRate,
        seekLead: { full: p.full.leadS, window: p.window.leadS },
        roomTone: p.roomToneBuffer?.duration ?? null,
        roomToneLevel: p.roomToneGain.gain.value,
        bleep: p.bleep !== null,
      };
    },
  };
}
