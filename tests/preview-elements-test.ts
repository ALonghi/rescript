/**
 * The preview's two elements, the bridge's still and a speed change's
 * handover (lib/previewElements.ts, lib/pictureBridge.ts,
 * lib/standbyPicture.ts, lib/respeed.ts), driven with stand-in media
 * elements and a stand-in canvas: what each element and the canvas show,
 * and when, as the player steps.
 * Run: bun tests/preview-elements-test.ts
 */
import { hiddenWakeMs, newPlayer, type PlayerState } from "../lib/previewPlayer";
import { attachBridgeCanvas, bridgeReady, drawStill, scheduleShow, shownByItself, SHOW_HOLD_MS, wantBridge } from "../lib/pictureBridge";
import { pageHidden, pageShown, park, showBridge, showPicture, takeOver } from "../lib/previewElements";
import { respeedTick } from "../lib/respeed";
import { earlyPicture, revealBridge } from "../lib/standbyPicture";
import { exportFrames } from "../lib/pauseFrames";
import { frameSeekTime, holdTimes, playingRate } from "../lib/sequencePlayback";
import { HIDDEN_SEEK_POLL_MS, hiddenReparkMs, reparkMs } from "../lib/preroll";
import { useEditorStore } from "../lib/store";
import { planEarly, unplan } from "../lib/prerollTimer";
import { editSequence, type MediaPiece } from "../lib/sequence";
import { getKeepRanges } from "../lib/edits";
import { placeInsertions } from "../lib/insertions";
import { rateMap } from "../lib/speed";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** A media element as far as the player goes: its clock (and how often it was set: a seek), play state, speed, style. */
class StandIn {
  seeks = 0;
  private t = 0;
  get currentTime(): number {
    return this.t;
  }
  set currentTime(t: number) {
    this.t = t;
    this.seeks++;
  }
  paused = true;
  ended = false;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  volume = 1;
  readyState = 4;
  seeking = false;
  videoWidth = 320;
  videoHeight = 180;
  currentSrc = "blob:media";
  style = { opacity: "", visibility: "", pointerEvents: "" };
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  requestVideoFrameCallback() {
    return 0;
  }
  addEventListener() {}
  getAttribute() {
    return null;
  }
}
/** The bridge's still element: its clock, frame, source and the events it fires. */
class Snap {
  currentTime = 0;
  seeking = false;
  readyState = 4;
  videoWidth = 320;
  videoHeight = 180;
  src = "";
  muted = false;
  preload = "";
  playsInline = false;
  handlers: Record<string, (() => void)[]> = {};
  addEventListener(type: string, fn: () => void) {
    (this.handlers[type] ??= []).push(fn);
  }
  getAttribute(name: string) {
    return name === "src" ? this.src : null;
  }
  removeAttribute() {
    this.src = "";
  }
  load() {}
  fire(type: string) {
    for (const fn of this.handlers[type] ?? []) fn();
  }
}
const g = globalThis as unknown as Record<string, unknown>;
g.HTMLVideoElement = StandIn;
g.document = { visibilityState: "visible", createElement: () => new Snap() };
// The early start's timer on the page's own (lib/wakeTimer.ts falls back to it): a worker would keep the test running.
g.Worker = undefined;

/** A canvas as far as the bridge goes: its style, size, drawing and scheduled animations. */
class Canvas {
  style = { opacity: "" };
  width = 0;
  height = 0;
  drawn = 0;
  anims: { startTime: number; cancelled: boolean; cancel: () => void; keyframes: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  getContext() {
    return { drawImage: () => void this.drawn++ };
  }
  animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    const a = {
      startTime: 0,
      cancelled: false,
      keyframes,
      options,
      cancel() {
        a.cancelled = true;
      },
    };
    this.anims.push(a);
    return a;
  }
}

function player(): { p: PlayerState; a: StandIn; b: StandIn; canvas: Canvas } {
  const p = newPlayer();
  const a = new StandIn();
  const b = new StandIn();
  p.els = [a as unknown as HTMLMediaElement, b as unknown as HTMLMediaElement];
  const canvas = new Canvas();
  attachBridgeCanvas(p.bridge, canvas as unknown as HTMLCanvasElement);
  p.offFor = [10, 10];
  p.drawn = [true, true];
  showPicture(p, 0);
  return { p, a, b, canvas };
}
const on = (el: StandIn) => el.style.opacity === "1";
/** The player's state read afresh (an assertion before narrows what TypeScript lets the next compare). */
const now = (p: PlayerState): PlayerState => p;
const opacity = (c: Canvas): string => c.style.opacity;
const drawn = (c: Canvas): number => c.drawn;

// --- the speed playing --------------------------------------------------------------------------------
{
  // The preview's speed went from 1× to 2× while media plays at 1× (no room for a handover before its piece's end):
  // it still plays at 1×, so the edit's clock is anchored at 1×, not 2× — anchored at 2×, every jump after read the
  // edit as far behind and cut up to 40 ms of sound to make it up.
  assert(playingRate("media", 1, 1, 2) === 1, "the element at 1× in a 1× piece: 1×, whatever the store says");
  assert(playingRate("media", 4, 2, 2) === 2, "at 4× in a 2× piece, the preview at 2×: 2×");
  assert(playingRate("media", 2.2, 1.1, 2) === 2, "(rounding: the preview's own)");
  assert(playingRate("hold", 1, 1, 2) === 2, "in a pause: the new speed at once (its clock takes it)");
  console.log("speed playing: ok");
}

// --- a speed change's handover dropped after its picture went over ------------------------------------
{
  const { p, a, b } = player();
  // Playing at 1× from 3 s; the preview's speed now 2×: handed over a moment ahead, the standby seeked there.
  a.currentTime = 3;
  a.paused = false;
  p.leads = [70];
  assert(respeedTick(p, a as unknown as HTMLMediaElement, 2, 20, true, 1000), "under way");
  assert(p.respeed !== null && b.paused && Math.abs(b.currentTime - p.respeed.at) < 1e-3, "the standby seeked to where it takes over");
  assert(b.playbackRate === 2, "prepared at the new speed while it waits");
  // Two vsyncs before it: the standby's picture on screen.
  a.currentTime = p.respeed.at - 0.02;
  respeedTick(p, a as unknown as HTMLMediaElement, 2, 20, true, 1200);
  assert(p.picture === 1 && on(b) && !on(a), "its picture went over");
  // The speed set back to 1× before the handover: dropped — and the picture back on the element playing (left on
  // the standby, it stayed frozen on its frame till the next jump).
  respeedTick(p, a as unknown as HTMLMediaElement, 1, 20, true, 1210);
  assert(p.respeed === null, "dropped");
  assert(now(p).picture === 0 && on(a) && !on(b), "the picture back on the element playing");
  console.log("speed change dropped: ok");
}

// --- a takeover by a standby already playing at another speed ------------------------------------------
{
  const { p, a, b } = player();
  // A playing; B started early for a jump at 1×, then the preview's speed went to 2×: it takes over still playing at 1× (its
  // speed set under it froze its picture: B7) and is handed over again at 2× (lib/respeed.ts).
  a.paused = false;
  b.paused = false;
  b.playbackRate = 1;
  p.early = { slot: 1, from: 3 };
  takeOver(p, 1, 2);
  assert(p.active === 1 && b.playbackRate === 1, "its speed not set while it plays");
  // One paused takes over at the speed given.
  const q = player();
  q.b.playbackRate = 1;
  takeOver(q.p, 1, 2);
  assert(q.b.playbackRate === 2, "a paused one: at the new speed");
  console.log("takeover at another speed: ok");
}

// --- the bridge's still, scheduled, and the standby re-seeked ------------------------------------------
{
  const { p, b, canvas } = player();
  // The standby waits on 3.0 (frame 90 at 30 fps): its still drawn, and set to go on screen of itself at 2000.
  park(p, 3, Infinity, 1000 / 60);
  drawStill(p.bridge, b as unknown as HTMLVideoElement, "blob:media", 90, 30, 1);
  assert(canvas.drawn === 1, "the still drawn from the standby");
  scheduleShow(p.bridge, 2000, 1);
  assert(p.bridge.scheduled !== null && canvas.anims.length === 1, "scheduled on the compositor");
  // On screen of itself for a second, ending transparent: the compositor holds a finished animation's last value
  // till the page takes it off, which a hidden page can't — shown again, it's drawn first as it last was, and a
  // still ending on screen showed over everything, seconds after its cut. Starting transparent: nothing of it before
  // its time, however that's filled (starting on screen, filled none, it showed from when it was scheduled).
  const { keyframes, options } = canvas.anims[0];
  // Its opacity at an offset into it, keyframes without one spaced evenly (as Web Animations does), linear between.
  const at = keyframes.map((f, k) => f.offset ?? k / Math.max(1, keyframes.length - 1));
  const opacityAt = (offset: number) => {
    const k = Math.max(0, at.findLastIndex((o) => o <= offset));
    const j = Math.min(k + 1, keyframes.length - 1);
    const span = at[j] - at[k];
    const [a, b] = [Number(keyframes[k].opacity), Number(keyframes[j].opacity)];
    return span > 0 ? a + ((b - a) * (offset - at[k])) / span : a;
  };
  assert(options.duration === SHOW_HOLD_MS, "a second");
  assert(opacityAt(0) === 0 && opacityAt(1) === 0, `transparent at both ends (${opacityAt(0)}, ${opacityAt(1)})`);
  assert(opacityAt(0.001) === 1 && opacityAt(0.5) === 1 && opacityAt(0.999) === 1, "on screen in between");
  // The standby re-seeked elsewhere before then (a speed change's handover, say): the still is no longer what comes.
  park(p, 9, Infinity, 1000 / 60);
  assert(p.bridge.scheduled === null && canvas.anims[0].cancelled, "its scheduled show dropped with it");
  assert(shownByItself(p.bridge, 2500) === null, "nothing goes on screen at 2000");
  console.log("still re-seeked: ok");
}

// --- the bridge's still drawn only once its element is on the frame wanted ----------------------------
{
  const { p, canvas } = player();
  wantBridge(p.bridge, "blob:media", 83, 30, 1);
  const snap = p.bridge.snap as unknown as Snap;
  assert(snap instanceof Snap && Math.abs(snap.currentTime - 167 / 60) < 1e-9, "(seeked to 83's middle)");
  // Its first frame loaded, the seek to 83 not yet under way (not seeking): not drawn as 83 — the canvas would show
  // the media's first frame in its place.
  snap.currentTime = 0;
  snap.fire("loadeddata");
  assert(drawn(canvas) === 0 && !bridgeReady(p.bridge, "blob:media", 83, 30, 1), "not drawn off its frame");
  // On it: drawn.
  snap.currentTime = 167 / 60;
  snap.fire("seeked");
  assert(drawn(canvas) === 1 && bridgeReady(p.bridge, "blob:media", 83, 30, 1), "drawn once on it");
  console.log("still drawn on its frame: ok");
}

// --- the bridge through a takeover ----------------------------------------------------------------------
{
  const { p, a, b, canvas } = player();
  // The bridge up in place of the standby's picture (the export's first frame, 83, where the standby waits on 82).
  park(p, 82.5 / 30, Infinity, 1000 / 60);
  p.bridge.held = { src: "blob:media", frame: 83, num: 30, den: 1 };
  showBridge(p, 1, 1000);
  assert(canvas.style.opacity === "1" && !on(a) && !on(b), "the still over both");
  // The standby takes over at the cut: the still stays up — taken down there, the standby's 82 showed till its
  // clock reached 83.
  takeOver(p, 1, 1);
  assert(p.active === 1 && p.bridge.on && canvas.style.opacity === "1" && !on(b), "still up through the takeover");
  // It presents 82 (its clock just started): still up; then 83: down, the standby's own picture on screen.
  const reach = (frame: number, at: number) => p.presented[1].push({ mediaTime: frame / 30, expectedDisplayTime: at + 16, at });
  b.currentTime = 83.2 / 30;
  reach(82, 1020);
  revealBridge(p, { grid: { num: 30, den: 1 }, now: 1030 }, b as unknown as HTMLMediaElement);
  assert(p.bridge.on, "82 presented, its clock on 83 (it jumps ahead as it starts): still up");
  reach(83, 1040);
  revealBridge(p, { grid: { num: 30, den: 1 }, now: 1050 }, b as unknown as HTMLMediaElement);
  assert(!now(p).bridge.on && opacity(canvas) === "0" && on(b), "83 presented: the standby's own picture");
  console.log("bridge through a takeover: ok");
}

// --- a jump's early start planned again at the preview's new speed ------------------------------------
{
  const { p, a, b } = player();
  // [0, 2.5] cut [3, 10] at 1×: playing at 2.3, the standby waiting on 3 — the early start planned, at 1×.
  const seq = editSequence(getKeepRanges([{ start: 2.5, end: 3 }], 10), placeInsertions([], [], 10), rateMap([]));
  const heldAt = holdTimes(seq, null);
  p.mode = { kind: "media", index: 0, piece: seq.pieces[0] as MediaPiece };
  p.seq = seq;
  p.leads = [70];
  a.currentTime = 2.3;
  a.paused = false;
  park(p, 3, Infinity, 1000 / 60);
  const tick = (rate: number) => ({ seq, heldAt, rate, win: null, grid: null, frame: 1 / 30, frames: null, now: 5000 });
  planEarly(p, tick(1), { index: 0, offset: 2.3 });
  assert(p.plan !== null && p.plan.rate === 1, "planned at 1×");
  // The preview's speed now 2× (the element playing still at 1×, its time to the cut the same): planned again at 2×,
  // not kept — kept, what plays after the cut started at 1×, to be handed over again.
  planEarly(p, tick(2), { index: 0, offset: 2.3 });
  const again = now(p).plan;
  assert(again !== null && again.rate === 2, "planned again at 2×");
  unplan(p);
  void b;
  console.log("early start at the new speed: ok");
}

// --- out of a pause that waits at its start ------------------------------------------------------------
{
  const { p, a } = player();
  // [0, 4] a 0.5 s pause, then on from 4: holding the pause's frame, the media after it to start early from its frame.
  const seq = editSequence(getKeepRanges([], 10), placeInsertions([{ id: 1, at: 4, duration: 0.5, fill: { kind: "pause" } }], [], 10), rateMap([]));
  const heldAt = holdTimes(seq, null);
  const hold = seq.pieces[1];
  assert(hold.kind === "hold", "(the pause)");
  // Entered with the edit 30 ms ahead: its clock waits 30 ms at its start (from 5000 to 5030), then runs 0.5 s.
  p.mode = { kind: "hold", index: 1, piece: hold, clock: { from: 0, startedAt: 5030, rate: 1 } };
  p.seq = seq;
  p.leads = [70];
  a.currentTime = heldAt(1);
  const tick = { seq, heldAt, rate: 1, win: null, grid: null, frame: 1 / 30, frames: null, now: 5000 };
  planEarly(p, tick, { index: 1, offset: 0 });
  // The pause ends at 5530: the media after it starts its lead (70 ms) before that, at 5460 — not 30 ms early.
  const plan = now(p).plan;
  assert(plan !== null && plan.on?.slot === 0 && Math.abs(plan.at - 5460) < 1e-6, `started its lead before the pause's real end (${plan?.at})`);
  unplan(p);
  console.log("out of a pause that waits: ok");
}

// --- what comes next needs a still that isn't ready: a frame the export shows holds instead ----------------
{
  // A plays [0, 4] at 3.9; the cut goes on at 5.52 (past the middle of frame 165: the export starts that piece on
  // 166), where B waits, showing 165. The canvas still holds the still of the cut before (frame 144, up over A):
  // a loop's end a frame past a cut, the wrap right after it. No still of 166 yet.
  const { p, a, b, canvas } = player();
  const cut = editSequence(getKeepRanges([{ start: 4, end: 5.52 }], 10), placeInsertions([], [], 10), rateMap([]));
  const frames = exportFrames(cut, { frameRate: { num: 30, den: 1 }, duration: 10 });
  const step = { seq: cut, heldAt: holdTimes(cut, null), rate: 1, win: null, grid: { num: 30, den: 1 }, frame: 1 / 30, frames, now: 9000 };
  a.currentTime = 3.9;
  a.paused = false;
  park(p, 5.52, Infinity, 1000 / 60);
  p.bridge.held = { src: "blob:media", frame: 144, num: 30, den: 1 };
  showBridge(p, 0, 8950);
  earlyPicture(p, step, { index: 0, offset: 3.9 }, a as unknown as HTMLMediaElement, 0, 1);
  // B's own picture (165, a frame the export doesn't show) stays off: the still up holds over both until B presents
  // the export's 166.
  assert(now(p).picture === 1 && p.bridge.on && p.bridgeUntil === 166 && !on(a) && !on(b), "the still up holds, till 166");
  takeOver(p, 1, 1);
  const reach = (frame: number, at: number) => p.presented[1].push({ mediaTime: frame / 30, expectedDisplayTime: at + 16, at });
  b.currentTime = 165.5 / 30;
  reach(165, 9020);
  revealBridge(p, { grid: { num: 30, den: 1 }, now: 9030 }, b as unknown as HTMLMediaElement);
  assert(now(p).bridge.on && !on(b), "165 presented: still held");
  reach(166, 9040);
  revealBridge(p, { grid: { num: 30, den: 1 }, now: 9050 }, b as unknown as HTMLMediaElement);
  assert(!now(p).bridge.on && opacity(canvas) === "0" && on(b), "166 presented: B's own picture");

  // No still up: the frame A shows now is drawn and held instead.
  const q = player();
  q.a.currentTime = 3.9;
  q.a.paused = false;
  park(q.p, 5.52, Infinity, 1000 / 60);
  const drawnBefore = drawn(q.canvas);
  earlyPicture(q.p, step, { index: 0, offset: 3.9 }, q.a as unknown as HTMLMediaElement, 0, 1);
  assert(drawn(q.canvas) === drawnBefore + 1 && now(q.p).bridge.held?.frame === 117, "A's frame drawn and held");
  assert(now(q.p).bridge.on && q.p.bridgeUntil === 166 && !on(q.a) && !on(q.b), "held over both, till 166");

  // Switched late, A already past the export's last frame of its piece (4.0 on: the frame limit): not held — held, a
  // frame the export doesn't show stayed up for the whole wait. B's own picture, as without a still.
  const r = player();
  r.a.currentTime = 4.01;
  r.a.paused = false;
  park(r.p, 5.52, Infinity, 1000 / 60);
  const drawnLate = drawn(r.canvas);
  earlyPicture(r.p, step, { index: 0, offset: 4 }, r.a as unknown as HTMLMediaElement, 0, 1);
  assert(drawn(r.canvas) === drawnLate && !now(r.p).bridge.on && on(r.b) && !on(r.a), "past the limit: not held, B's own picture");
  console.log("a still not ready: a frame the export shows held: ok");
}

// --- a hidden page: the element on screen in its last frame keeps its frame till it's needed --------------
{
  const { p, a, b } = player();
  const doc = g.document as { visibilityState: string };
  const v60 = 1000 / 60;
  // Playing A at 2.0 s, its picture on screen; B waits on 3.0 for the cut there.
  a.currentTime = 2;
  a.paused = false;
  park(p, 3, 1000, v60, 180);
  assert(p.parked?.slot === 1 && Math.abs(b.currentTime - 3) < 1e-3, "(B waits on the cut)");
  p.offFor = [0, 10];
  // The page goes hidden: A's picture is on screen in its last frame, which Chromium draws first when it's shown.
  doc.visibilityState = "hidden";
  pageHidden(p);
  assert(p.stale[0] === 2 && p.stale[1] === null, "A on screen in the page's last frame, B not");
  // Hidden, the cut: B takes over, A played up to it.
  a.currentTime = 3;
  takeOver(p, 1, 1);
  assert(p.active === 1 && a.paused, "(B plays on)");
  // The jump after (5.5, due in 2.4 s): A isn't seeked there — on return, the page's last frame showed it with that
  // later piece's frame — but goes back on the frame it showed there; the tab is to step when it's due within what
  // A needs to be seeked and started.
  park(p, 5.5, 2400, v60, 180);
  assert(p.parked === null && Math.abs(a.currentTime - frameSeekTime(2)) < 1e-9, `A back on its frame (${a.currentTime})`);
  // There, within a frame of it (a browser reporting its time a little off after the seek): not seeked again.
  a.currentTime = 2.0005;
  const seeks = a.seeks;
  park(p, 5.5, 2390, v60, 180);
  assert(a.seeks === seeks, "not seeked again");
  const by = now(p).wakeBy;
  assert(by !== null && Math.abs(by - (performance.now() + 2390 - 180)) < 50, "a step asked for when it's due within that");
  // Closer (due in 300 ms): still waiting; the tab steps as it comes due within what A needs, 120 ms on — sooner
  // than its readout tick.
  park(p, 5.5, 300, v60, 180);
  assert(p.parked === null, "still waits");
  const wake = hiddenWakeMs(p, performance.now());
  assert(wake > 100 && wake <= 120, `the tab steps then (${wake})`);
  // Due within it: seeked there now, a step asked for shortly (its early start is put on the timer once it's there).
  park(p, 5.5, 170, v60, 180);
  assert(now(p).parked?.slot === 0 && Math.abs(a.currentTime - 5.5) < 1e-3, "seeked just in time");
  const poll = now(p).wakeBy;
  assert(poll !== null && poll - performance.now() <= HIDDEN_SEEK_POLL_MS + 1, "a step soon after");
  // What it needs: its seek (a vsync, the slowest seek, hold-ups), its lead, a few of the hidden tab's steps.
  assert(hiddenReparkMs(reparkMs([40, 60], v60, true), 70) === v60 + 60 + 70 + 3 * HIDDEN_SEEK_POLL_MS, "its need");
  // The page shows again, A waiting ready on what plays next: noted for the next step, nothing kept beyond it.
  doc.visibilityState = "visible";
  pageShown(p);
  assert(now(p).shownBack === 0 && p.stale[0] === null && p.stale[1] === null, "A noted for the next step");
  // That step (B plays [0, 4] at 3.9, the cut to 5.5 next, A waiting there): A's picture stays up — the page's last
  // frame has it already — not the frame B plays for a moment, then A's again at the jump.
  const cut = editSequence(getKeepRanges([{ start: 4, end: 5.5 }], 10), placeInsertions([], [], 10), rateMap([]));
  const step = { seq: cut, heldAt: holdTimes(cut, null), rate: 1, win: null, grid: { num: 30, den: 1 }, frame: 1 / 30, frames: null, now: 9000 };
  earlyPicture(p, step, { index: 0, offset: 3.9 }, b as unknown as HTMLMediaElement, 0, 0);
  assert(now(p).picture === 0 && on(a) && !on(b), "A's picture stays up");
  console.log("hidden page, the element on its last frame: ok");
}

// --- shown again, the standby in its last frame waiting on an in point past a frame's middle ------------------
{
  const { p, a, b, canvas } = player();
  // B plays [0, 4] at 3.9; the cut goes on at 5.52, past the middle of frame 165 (5.5167): the export starts that
  // piece on 166, and A, waiting on 5.52, shows 165. The still of 166 is ready.
  const cut = editSequence(getKeepRanges([{ start: 4, end: 5.52 }], 10), placeInsertions([], [], 10), rateMap([]));
  const frames = exportFrames(cut, { frameRate: { num: 30, den: 1 }, duration: 10 });
  takeOver(p, 1, 1);
  b.paused = false;
  park(p, 5.52, Infinity, 1000 / 60);
  p.bridge.held = { src: "blob:media", frame: 166, num: 30, den: 1 };
  const step = { seq: cut, heldAt: holdTimes(cut, null), rate: 1, win: null, grid: { num: 30, den: 1 }, frame: 1 / 30, frames, now: 9000 };
  earlyPicture(p, step, { index: 0, offset: 3.9 }, b as unknown as HTMLMediaElement, 0, 0);
  // Its own picture (165, a frame the export doesn't show) stays off: the still of 166 over both, as at a cut.
  assert(now(p).bridge.on && opacity(canvas) === "1" && !on(a) && !on(b), "the export's frame, not A's own");
  console.log("shown again, the bridge's still: ok");
}

// --- a hidden page shown again with that element back on its frame -------------------------------------
{
  const { p, a, b } = player();
  const doc = g.document as { visibilityState: string };
  a.currentTime = 2;
  p.offFor = [0, 10];
  doc.visibilityState = "hidden";
  pageHidden(p);
  a.currentTime = 3;
  takeOver(p, 1, 1);
  park(p, 5.5, 2400, 1000 / 60, 180);
  useEditorStore.setState({ playing: true });
  doc.visibilityState = "visible";
  pageShown(p);
  // A shows what the page last showed, on its frame: B's picture, playing, goes up as the page's next frame.
  assert(p.picture === 1 && on(b) && !on(a), "B's picture");
  // B playing (off screen when the page went hidden): seeked at once while hidden, as before.
  useEditorStore.setState({ playing: false });
  console.log("hidden page, shown with the element back on its frame: ok");
}

console.log("ALL PREVIEW ELEMENT TESTS PASSED");
