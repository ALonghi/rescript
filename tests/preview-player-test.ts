/**
 * The preview's player a step at a time (lib/previewPlayer.ts `tick`), with
 * stand-in media elements and canvases on a clock of the test's own:
 * - stopped, the element waits on the export's frame at the playhead (the
 *   playhead keeping its own time), from a seek and from playback stopping;
 *   the stopped picture's still goes up where a play would first show
 *   another frame, stays over a start from there until the edit's clock
 *   leaves that frame, and comes down for a start elsewhere;
 * - Play Around going back stops on the export's frame there;
 * - a hidden tab's jumps: the element still on screen in the page's last
 *   frame is seeked in time for each jump, timed from where playback is,
 *   not the readout (which waits before an end there);
 * - playback started inside a speed range plays at its speed from the start;
 * - the bridge comes down once the element behind it presents its frame,
 *   a speed change under way or not.
 * Run: bun tests/preview-player-test.ts
 */
export {};

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
/** A value read afresh (an assertion before narrows what TypeScript lets the next compare). */
const read = (v: unknown): unknown => v;

/** The test's clock (ms): performance.now() for the player. */
let clock = 1000;
performance.now = () => clock;

/** A media element as far as the player goes: its clock, seeks (with how long one takes), play state, speed, style. */
class StandIn {
  static seekMs = 0;
  private t = 0;
  seekDone = -Infinity;
  seeks: number[] = [];
  paused = true;
  ended = false;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  volume = 1;
  readyState = 4;
  videoWidth = 320;
  videoHeight = 180;
  currentSrc = "blob:media";
  style = { opacity: "", visibility: "", pointerEvents: "" };
  get currentTime(): number {
    return this.t;
  }
  set currentTime(t: number) {
    this.t = t;
    this.seeks.push(clock);
    this.seekDone = clock + StandIn.seekMs;
  }
  get seeking(): boolean {
    return clock < this.seekDone;
  }
  /** Played on by `ms` of the test's clock (not while seeking). */
  advance(ms: number) {
    if (!this.paused && !this.seeking) this.t += (ms / 1000) * this.playbackRate;
  }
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
/** A canvas: its style, what it holds, and the animations scheduled on it. */
class Canvas {
  style = { opacity: "" };
  width = 0;
  height = 0;
  drawn = 0;
  getContext() {
    return { drawImage: () => void this.drawn++ };
  }
  animate() {
    return { startTime: 0, cancel() {} };
  }
}
const g = globalThis as unknown as Record<string, unknown>;
g.HTMLVideoElement = StandIn;
const doc = { visibilityState: "visible", createElement: () => ({ addEventListener() {}, getAttribute: () => null, removeAttribute() {}, load() {} }) };
g.document = doc;
// The early start's timer on the page's own (lib/wakeTimer.ts falls back to it): steps take them off (`unplan`).
g.Worker = undefined;

const { newPlayer, tick, hiddenWakeMs } = await import("../lib/previewPlayer");
const { attachBridgeCanvas } = await import("../lib/pictureBridge");
const { attachStillCanvas } = await import("../lib/stoppedStill");
const { pageHidden, showBridge, showPicture } = await import("../lib/previewElements");
const { unplan } = await import("../lib/prerollTimer");
const { selectSequence } = await import("../lib/editPlan");
const { exportFrames } = await import("../lib/pauseFrames");
const { useEditorStore } = await import("../lib/store");

type Player = ReturnType<typeof newPlayer>;
const on = (el: StandIn) => el.style.opacity === "1";

/** A player with two stand-ins (A on screen) and both canvases. */
function player(): { p: Player; a: StandIn; b: StandIn; bridge: Canvas; still: Canvas } {
  const p = newPlayer();
  const a = new StandIn();
  const b = new StandIn();
  p.els = [a as unknown as HTMLMediaElement, b as unknown as HTMLMediaElement];
  const bridge = new Canvas();
  const still = new Canvas();
  attachBridgeCanvas(p.bridge, bridge as unknown as HTMLCanvasElement);
  attachStillCanvas(p.still, still as unknown as HTMLCanvasElement);
  p.drawn = [true, true];
  p.offFor = [0, 10];
  p.intervals = Array(10).fill(1000 / 60);
  showPicture(p, 0);
  return { p, a, b, bridge, still };
}

/** The store as a 10 s clip at `fps` with `cuts`, stopped at `currentTime` with A as its element. */
function stoppedAt(a: StandIn, currentTime: number, cuts: { start: number; end: number }[], fps = 29.97) {
  useEditorStore.setState({
    duration: 10,
    words: [],
    manualCuts: cuts.map((c, i) => ({ id: i + 1, ...c })),
    insertions: [],
    speedRegions: [],
    mediaKind: "video",
    videoFile: null,
    playbackRate: 1,
    currentTime,
    insertPlayhead: null,
    playing: false,
    playWindow: null,
    retakePreview: null,
    videoEl: a as unknown as HTMLMediaElement,
  } as never);
  // The frame rate the grid takes without the media's own read: the export's fallback, 30 fps, unless set.
  void fps;
}

/** `ms` of the test's clock, both elements playing on, then a step. */
function step(p: Player, els: StandIn[], ms = 1000 / 60) {
  clock += ms;
  for (const el of els) el.advance(ms);
  tick(p, clock);
}

// --- stopped: on the export's frame at the playhead, its own time kept ----------------------------------
{
  const { p, a, still } = player();
  // A cut at [3, 3.4] (the grid at 30 fps, no frame rate read): the range after it starts at edited 3.0 s, on grid
  // frame 90 exactly. 3.47 s (70 ms in): edited 3.07, grid frame 92 (from 3.0667), whose middle plays source 3.4833:
  // the export's frame there is 104; the playhead's own time, 3.47, is in 104 too (3.4667 to 3.5): waited on there.
  stoppedAt(a, 3.47, [{ start: 3, end: 3.4 }]);
  tick(p, clock);
  assert(Math.abs(a.currentTime - 3.47) < 1e-5, `in the export's frame already: waits on the playhead's own time (${a.currentTime})`);
  assert(!p.still.on, "no still: playing on from there shows that frame");
  // A click a millisecond past the cut: the store moves the playhead, not the element; the player then has it wait on
  // the export's frame there — grid frame 90 starts the range after the cut, 3.0 to 3.0333, its middle playing
  // source 3.4167: frame 102 — on its middle, while the playhead stays at 3.401 (frame 102 too: inside it).
  useEditorStore.getState().seekTo(3.401);
  assert(Math.abs(a.currentTime - 3.47) < 1e-5, "the store's seek, stopped, leaves the element to the player");
  step(p, [a]);
  assert(Math.abs(useEditorStore.getState().currentTime - 3.401) < 1e-9, "the playhead keeps its own time");
  assert(Math.abs(a.currentTime - 3.401) < 1e-5, `3.401 is inside 102: waited on there (${a.currentTime})`);
  // 3.43 (edited 3.03, grid frame 90 still, up to 3.0333): the export shows 102 there; 3.43 is in 102 too.
  // 3.432 (edited 3.032, grid frame 90, 0.4 ms from its end): the export shows 102; 3.432 is in 102 (3.4 to 3.4333)
  // but within a millisecond of its end — waited on at 102's middle.
  useEditorStore.getState().seekTo(3.4325);
  step(p, [a]);
  assert(Math.abs(a.currentTime - (102.5 / 30 + 1e-6)) < 1e-9, `near its edge: on 102's middle (${a.currentTime})`);
  // Played from there, it's seeked back to 3.4325, 0.8 ms from 102's end, where a time base's rounding can decide
  // which frame shows: the still of 102 goes up over a start, to be sure.
  step(p, [a]);
  assert(p.still.on && p.still.frame === 102 && still.drawn === 1, "near an edge: the still of 102 up");
  console.log("stopped, the export's frame: ok");
}

// --- the stopped picture's still over a start ------------------------------------------------------------
{
  const { p, a, still } = player();
  // A cut at [3, 3.41]: the range after it starts at 3.41 s (on edited 3.0, grid frame 90); its frames' middles play
  // source 3.41 + (k + 0.5) / 30. Stopped at 3.47 (edited 3.06, grid frame 91, middle 3.05 → source 3.46): the
  // export shows 103 there; 3.47 is in 104. A play from there (sound at 3.47) would first show 104, then the frame
  // after the export's next: the element waits on 103's middle, the still of it up over the start.
  stoppedAt(a, 3.47, [{ start: 3, end: 3.41 }]);
  tick(p, clock);
  assert(Math.abs(a.currentTime - (103.5 / 30 + 1e-6)) < 1e-9, `on the export's 103 (${a.currentTime})`);
  step(p, [a]);
  assert(p.still.on && still.style.opacity === "1" && still.drawn === 1 && p.still.frame === 103, "the still of 103 up, drawn from the element");
  // Played from there: the store has the element on the playhead's own time, under the still.
  useEditorStore.getState().togglePlayback();
  assert(Math.abs(a.currentTime - (3.47 + 1e-6)) < 1e-9 && !a.paused, "playing from the playhead's own time");
  step(p, [a], 1);
  assert(p.still.on && p.still.startedAt !== null, "the still stays over the start");
  // The element's sound takes its lead: its clock stands still a while — still up.
  for (let i = 0; i < 4; i++) {
    clock += 1000 / 60;
    tick(p, clock);
  }
  assert(p.still.on, "its clock standing still (its lead): still up");
  // Its clock runs: past grid frame 91's end (edited 3.0667, source 3.4767), down.
  for (let i = 0; i < 3 && p.still.on; i++) step(p, [a]);
  assert(!p.still.on && read(still.style.opacity) === "0", `past the export's frame: down (at ${a.currentTime.toFixed(4)})`);
  assert(a.currentTime > 3.4767 - 1e-3, "not before its clock got there");
  console.log("the still over a start: ok");

  // Stopped there again, then playback started elsewhere (Play Around from 2 s before): down at once.
  const q = player();
  stoppedAt(q.a, 3.47, [{ start: 3, end: 3.41 }]);
  tick(q.p, clock);
  step(q.p, [q.a]);
  assert(q.p.still.on, "(the still up)");
  useEditorStore.getState().playAround(3.06);
  step(q.p, [q.a], 1);
  assert(!q.p.still.on, "a start elsewhere: the still down");
  useEditorStore.setState({ playing: false, playWindow: null });
  console.log("a start elsewhere: ok");
}

// --- playback stopped: the playhead where the element stopped, the element on the export's frame there ------
{
  const { p, a } = player();
  stoppedAt(a, 3.42, [{ start: 3, end: 3.41 }]);
  tick(p, clock);
  useEditorStore.getState().togglePlayback();
  for (let i = 0; i < 3; i++) step(p, [a]);
  // Stopped by the viewer at 3.47 (the element paused from the store): the playhead goes where it stopped, its own
  // time kept; the export shows 103 there (the element's time is in 104): the element goes onto 103's middle.
  a.currentTime = 3.47;
  useEditorStore.getState().togglePlayback();
  step(p, [a]);
  const head = useEditorStore.getState().currentTime;
  assert(Math.abs(head - 3.47) < 2e-6, `the playhead where the element stopped, to a microsecond (${head})`);
  assert(Math.abs(a.currentTime - (103.5 / 30 + 1e-6)) < 1e-9, `the element on the export's 103 (${a.currentTime})`);
  console.log("playback stopped: ok");
}

// --- a late handover: the frame held till what plays presents the export's first frame ---------------------------
{
  // A plays [0, 4] to its end; B wasn't ready for the cut's far side (5.52, whose first frame in the export is 166)
  // when the picture was due, so A's last frame (119) was held over it on the bridge (lib/standbyPicture.ts
  // `holdLate`). At the cut, whatever takes over — B, waiting there by then, or A seeked there — the held frame stays
  // up over it until it presents 166: taken down, B's 165 showed (or A's frame past the end while seeking, then 165).
  const { p, a, b, bridge } = player();
  stoppedAt(a, 3.9, [{ start: 4, end: 5.52 }]);
  tick(p, clock);
  useEditorStore.getState().togglePlayback();
  step(p, [a]);
  p.bridge.held = { src: "blob:media", frame: 119, num: 30, den: 1 };
  showBridge(p, 0, clock, Infinity);
  for (let i = 0; i < 12 && p.mode.kind === "media" && p.mode.index === 0; i++) step(p, [a, b]);
  assert(p.mode.kind === "media" && p.mode.index === 1, "(past the cut)");
  assert(p.bridge.on && p.bridgeUntil === 166 && bridge.style.opacity === "1", `held over the late handover till 166 (${p.bridgeUntil})`);
  // It presents 165 (on 5.52): still held; then 166: down.
  const present = (frame: number) => p.presented[p.active].push({ mediaTime: frame / 30, expectedDisplayTime: clock + 16, at: clock });
  present(165);
  step(p, [a, b]);
  assert(p.bridge.on, "165 presented: still held");
  present(166);
  step(p, [a, b]);
  assert(!p.bridge.on && read(bridge.style.opacity) === "0", "166 presented: its own picture");
  useEditorStore.setState({ playing: false });
  step(p, [a, b]);

  // B never ready (its seeks slow): A, seeked there itself, under the held frame till it presents 166.
  const q = player();
  stoppedAt(q.a, 3.9, [{ start: 4, end: 5.52 }]);
  tick(q.p, clock);
  useEditorStore.getState().togglePlayback();
  step(q.p, [q.a]);
  q.p.bridge.held = { src: "blob:media", frame: 119, num: 30, den: 1 };
  showBridge(q.p, 0, clock, Infinity);
  // B's seek onto the cut's far side (it was parked there stopped) still under way, and every seek from here takes 5 s:
  // B never gets there in time.
  q.b.seekDone = clock + 5000;
  StandIn.seekMs = 5000;
  for (let i = 0; i < 12 && q.p.mode.kind === "media" && q.p.mode.index === 0; i++) step(q.p, [q.a, q.b]);
  StandIn.seekMs = 0;
  assert(q.p.mode.kind === "media" && q.p.mode.index === 1 && q.p.active === 0, "(past the cut, on A)");
  assert(q.p.bridge.on && q.p.bridgeUntil === 166, `held over A, seeked there, till 166 (${q.p.bridgeUntil})`);
  // A's seek done: it plays from 5.52.
  q.a.seekDone = -Infinity;
  const presentA = (frame: number) => q.p.presented[0].push({ mediaTime: frame / 30, expectedDisplayTime: clock + 16, at: clock });
  presentA(165);
  step(q.p, [q.a]);
  assert(q.p.bridge.on, "A's 165: still held");
  presentA(166);
  step(q.p, [q.a]);
  assert(!q.p.bridge.on, "A's 166: its own picture");
  useEditorStore.setState({ playing: false });
  step(q.p, [q.a]);
  console.log("a late handover: ok");
}

// --- the late hold over a bridge already up, and never a frame past the end -------------------------------------
{
  // A plays to the cut at 4 (the export's last frame before it 119); B's seeks are slow, never ready for 5.52. A cut's
  // still (116) is up over A until A presents 117. The picture's due with nothing ready as A presents 119 — its
  // decoder a frame on from its clock as it starts: the still stays up as it is, the late hold, not taken down for
  // A's 119 and A drawn onto it then (the frame drawn was the one past the end: 2 of 130 loop wraps, 30 fps).
  const { p, a, b, bridge } = player();
  stoppedAt(a, 3.9, [{ start: 4, end: 5.52 }]);
  tick(p, clock);
  useEditorStore.getState().togglePlayback();
  step(p, [a]);
  b.seekDone = clock + 5000;
  StandIn.seekMs = 5000;
  p.bridge.held = { src: "blob:media", frame: 116, num: 30, den: 1 };
  showBridge(p, 0, clock, 117);
  const drawn = bridge.drawn;
  // Before its clock says the picture's due: by the frame it presents.
  while (a.currentTime < 3.91) step(p, [a, b]);
  p.presented[0].push({ mediaTime: 119 / 30, expectedDisplayTime: clock + 16, at: clock });
  step(p, [a, b]);
  assert(p.bridge.on && p.bridgeUntil === Infinity, `the still kept up as the late hold (${p.bridgeUntil})`);
  assert(bridge.drawn === drawn && p.bridge.held?.frame === 116, `not drawn from A (${p.bridge.held?.frame})`);
  useEditorStore.setState({ playing: false });
  step(p, [a, b]);

  StandIn.seekMs = 0;

  // No bridge up, and A has presented 120 — past the end — while its clock is still in 118: nothing drawn from it, with
  // B waiting on the cut's far side (its still not fetched: A's frame would be held over the handover) or not.
  for (const ready of [true, false]) {
    const q = player();
    stoppedAt(q.a, 3.9, [{ start: 4, end: 5.52 }]);
    tick(q.p, clock);
    useEditorStore.getState().togglePlayback();
    step(q.p, [q.a]);
    if (!ready) q.b.seekDone = Infinity;
    while (q.a.currentTime < 3.93) step(q.p, [q.a, q.b]);
    // (Nothing up over it: a frame held earlier off.)
    showPicture(q.p, 0);
    q.p.bridge.held = null;
    const before = q.bridge.drawn;
    q.p.presented[0].push({ mediaTime: 120 / 30, expectedDisplayTime: clock + 16, at: clock });
    step(q.p, [q.a, q.b]);
    assert(q.bridge.drawn === before && q.p.bridge.held === null, `A presented the frame past the end: not held (B ready: ${ready})`);
    useEditorStore.setState({ playing: false });
    step(q.p, [q.a, q.b]);
  }
  console.log("the late hold over a bridge up: ok");
}

// --- a hidden tab's jumps ---------------------------------------------------------------------------------
{
  // Cuts every 1.5 s; playing from 0.2 with A on screen, the page goes hidden. Each jump: the standby takes over,
  // waiting there (not the element playing seeked, a stall). As committed, A — on screen in the page's last frame —
  // was due to be seeked from the readout, which waits before an end in a hidden tab: never in time, every jump after
  // the first a seek of the element playing.
  StandIn.seekMs = 40;
  const { p, a, b } = player();
  p.leads = [70];
  p.seeks = [40];
  stoppedAt(a, 0.2, [1, 2.5, 4, 5.5, 7].map((s) => ({ start: s, end: s + 0.5 })));
  tick(p, clock);
  useEditorStore.getState().togglePlayback();
  for (let i = 0; i < 5; i++) step(p, [a, b]);
  doc.visibilityState = "hidden";
  pageHidden(p);
  const seeksBefore = [a.seeks.length, b.seeks.length];
  let takeovers = 0;
  let playingSeeks = 0;
  let last = p.active;
  const startSeeks = (el: StandIn) => el.seeks.length;
  for (let i = 0; i < 400 && clock < 9000; i++) {
    const before = [startSeeks(a), startSeeks(b)];
    const playing = p.els[p.active] as unknown as StandIn;
    const wasPaused = playing.paused;
    tick(p, clock);
    unplan(p);
    if (p.active !== last) {
      takeovers++;
      last = p.active;
    } else if (!wasPaused && startSeeks(playing) > before[p.els.indexOf(playing as unknown as HTMLMediaElement)]) playingSeeks++;
    const ms = hiddenWakeMs(p, clock);
    clock += ms;
    a.advance(ms);
    b.advance(ms);
  }
  doc.visibilityState = "visible";
  useEditorStore.setState({ playing: false });
  void seeksBefore;
  assert(playingSeeks === 0, `no jump seeks the element playing (${playingSeeks})`);
  assert(takeovers >= 4, `the standby takes over at the jumps (${takeovers})`);
  StandIn.seekMs = 0;
  console.log(`hidden tab, jumps: ok (${takeovers} takeovers)`);
}

// --- playback started inside a speed range -----------------------------------------------------------------
{
  // A 2× range over 0.9 to 1.5 s; stopped at 1.25 with the element at 1× (the preview's speed): played, it plays at
  // 2× from the start — as committed it played on at 1× (till a speed handover, or, this close to the range's end,
  // through the rest of it and into the next piece).
  const { p, a } = player();
  stoppedAt(a, 1.25, []);
  useEditorStore.setState({ speedRegions: [{ id: 1, start: 0.9, end: 1.5, rate: 2 }] } as never);
  tick(p, clock);
  assert(a.playbackRate === 1, "(stopped at 1×)");
  useEditorStore.getState().togglePlayback();
  assert(read(a.playbackRate) === 2, `set before it plays: 2× (${a.playbackRate})`);
  for (let i = 0; i < 5; i++) step(p, [a]);
  assert(read(a.playbackRate) === 2 && p.respeed === null, "playing on at 2×, nothing to hand over");
  useEditorStore.setState({ playing: false, speedRegions: [] } as never);
  step(p, [a]);
  console.log("start in a speed range: ok");
}

// --- the bridge while the preview's speed changes ------------------------------------------------------------
{
  // Cut [4, 5.52] (30 fps): the piece after it starts on 166 in the export; B took over there (it waited on 165),
  // behind the bridge, and plays. The preview's speed goes to 2×: the bridge still comes down once B presents 166 —
  // as committed, it stayed up while the speed change was handed over (183 ms, B playing 166 to 171 behind it).
  const { p, a, b, bridge } = player();
  useEditorStore.setState({
    duration: 10, words: [], manualCuts: [{ id: 1, start: 4, end: 5.52 }], insertions: [], speedRegions: [], mediaKind: "video",
    videoFile: null, playbackRate: 1, currentTime: 5.53, insertPlayhead: null, playing: true, playWindow: null, retakePreview: null,
  } as never);
  const seq = selectSequence(useEditorStore.getState());
  p.seq = seq;
  p.mode = { kind: "media", index: 1, piece: seq.pieces[1] as never };
  p.active = 1;
  b.paused = false;
  b.currentTime = 5.53;
  a.currentTime = 5.52;
  p.written = { currentTime: 5.53, insertPlayhead: null };
  p.offFor = [10, 10];
  p.bridge.held = { src: "blob:media", frame: 166, num: 30, den: 1 };
  showBridge(p, 1, clock, 166);
  assert(on(b) && bridge.style.opacity === "1", "(B on under the bridge)");
  useEditorStore.setState({ playbackRate: 2 });
  let downAt: number | null = null;
  const t0 = clock;
  for (let i = 0; i < 14 && downAt === null; i++) {
    clock += 1000 / 60;
    for (const el of [a, b]) el.advance(1000 / 60);
    // B presents a frame every other vsync (30 fps), reported.
    p.presented[1].push({ mediaTime: Math.floor(b.currentTime * 30) / 30, expectedDisplayTime: clock + 16, at: clock });
    tick(p, clock);
    if (!p.bridge.on) downAt = clock - t0;
  }
  assert(downAt !== null && downAt <= 40, `down once B presents 166, speed change or not (${downAt} ms)`);
  useEditorStore.setState({ playing: false, playbackRate: 1 });
  console.log("bridge through a speed change: ok");
}

// --- Play Around going back: on the export's frame there -----------------------------------------------------------
{
  // A cut at [3, 3.41]; Play Around back to 3.47 (edited 3.06), where the export shows 103 (the element's own time is
  // in 104): the stretch over, it stops there, the element on 103's middle — not 104, the frame the export doesn't
  // show there.
  const { p, a, b } = player();
  stoppedAt(a, 3.47, [{ start: 3, end: 3.41 }]);
  tick(p, clock);
  const seq = selectSequence(useEditorStore.getState());
  const frames = exportFrames(seq, { frameRate: { num: 30, den: 1 }, duration: 10, pictureEnd: null })!;
  assert(frames.at(1, 0.06)!.frame === 103, "(the export's frame there: 103)");
  useEditorStore.getState().playWindowed({ from: 2.9, to: 3.2, loop: false, back: 3.06 });
  for (let i = 0; i < 60 && useEditorStore.getState().playing; i++) step(p, [a, b]);
  for (let i = 0; i < 3; i++) step(p, [a, b]);
  const el = p.els[p.active] as unknown as StandIn;
  const s = useEditorStore.getState();
  assert(!s.playing && Math.abs(s.currentTime - 3.47) < 1e-6, `back at the playhead's own time (${s.currentTime})`);
  assert(Math.floor(el.currentTime * 30 + 1e-6) === 103, `on the export's frame, 103 (${el.currentTime})`);
  console.log("Play Around going back: ok");
}

console.log("ALL PREVIEW PLAYER TESTS PASSED");
