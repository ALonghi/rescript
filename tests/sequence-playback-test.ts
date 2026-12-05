/**
 * The preview's playback decisions (lib/sequencePlayback.ts): where the
 * playhead is in the edit's sequence — on the recording, in a cut, inside a
 * pause or a copy — what follows the end of each piece (play on, hold, jump,
 * end), where the standby element waits for the next jump, when a hidden tab
 * should wake, the stretch Play Around plays and when a played stretch is
 * over (a jump right after it, the edit's end), a pause's clock when the
 * speed changes under it, whose room tone plays (a pause's, not a copy's;
 * one element's), at what level and until when, faded in and out as the
 * export fades it (lib/audio/previewCleanup.ts), where the playhead goes
 * when an edit or an undo changes the pause or copy it's in, and, stopped,
 * whether the element follows the playhead or the playhead the element; and
 * that a seek playback goes on from lands on the frame holding its time
 * (stopped, the element waits on the export's frame instead:
 * tests/stopped-frame-test.ts).
 * Run: bun tests/sequence-playback-test.ts
 */
import { fillLevels, HOLD_RAMP_S, holdEnd } from "../lib/audio/previewCleanup";
import { editClock } from "../lib/clocks";
import { getKeepRanges } from "../lib/edits";
import { copyInsertion, placeInsertions } from "../lib/insertions";
import { editSequence, exportRanges } from "../lib/sequence";
import {
  aroundWindow,
  continues,
  FRAME_SEEK_NUDGE_S,
  frameSeekTime,
  heldPause,
  hiddenWake,
  holdAtRate,
  holdFrame,
  holdOffset,
  holdTone,
  locate,
  mediaOverrun,
  nextJump,
  playheadAfterEdit,
  playedSince,
  seekToEnter,
  startable,
  playheadAt,
  rangeWindow,
  samePlayhead,
  spotAtEdited,
  spotEdited,
  startsShowing,
  stepAfter,
  stoppedSync,
  wakeIn,
  windowEnd,
} from "../lib/sequencePlayback";
import { rateMap } from "../lib/speed";
import type { Insertion, TimeRange } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}
function near(a: number, b: number, msg: string, eps = 1e-6) {
  assert(Math.abs(a - b) < eps, `${msg}: ${a} vs ${b}`);
}

const pause = (id: number, at: number, duration: number): Insertion => ({ id, at, duration, fill: { kind: "pause" } });

/**
 * 10 s recording, [4, 5] cut, a 1 s pause at 2, a copy of [6, 7] played at 8,
 * and [8.5, 9.5] at 2×.
 */
const CUTS: TimeRange[] = [{ start: 4, end: 5 }];
const PLACED = placeInsertions([pause(1, 2, 1), copyInsertion(2, 8, { start: 6, end: 7 })], CUTS, 10);
const RATES = rateMap([{ id: 1, start: 8.5, end: 9.5, rate: 2 }]);
const SEQ = editSequence(getKeepRanges(CUTS, 10), PLACED, RATES);
const EDIT = editClock(CUTS, PLACED, RATES);
const at = (currentTime: number, insert: { id: number; offset: number } | null = null) => ({ currentTime, insertPlayhead: insert });

// The sequence: [0,2] pause [2,4] [5,8] copy[6,7] [8,8.5] [8.5,9.5]@2 [9.5,10]
eq(
  SEQ.pieces.map((p) => (p.kind === "hold" ? "hold" : `${p.start}-${p.end}${p.insertion ? "c" : ""}${p.rate !== 1 ? `@${p.rate}` : ""}`)),
  ["0-2", "hold", "2-4", "5-8", "6-7c", "8-8.5", "8.5-9.5@2", "9.5-10"],
  "the edit in play order"
);

// --- where the playhead is ------------------------------------------------------------------
{
  eq(locate(SEQ, at(1), EDIT), { index: 0, offset: 1 }, "on the recording");
  eq(locate(SEQ, at(4.5), EDIT), { index: 3, offset: 0 }, "inside the cut: where play goes on from");
  eq(locate(SEQ, at(2, { id: 1, offset: 0.4 }), EDIT), { index: 1, offset: 0.4 }, "inside the pause");
  eq(locate(SEQ, at(6.5, { id: 2, offset: 0.5 }), EDIT), { index: 4, offset: 0.5 }, "inside the copy (not at 6.5 on the recording)");
  eq(locate(SEQ, at(6.5), EDIT), { index: 3, offset: 1.5 }, "6.5 on the recording is the recording's own place");
  eq(locate(SEQ, at(9), EDIT), { index: 6, offset: 0.25 }, "in a 2× stretch, edited seconds are half");
  near(spotEdited(SEQ, { index: 6, offset: 0.25 }), 2 + 1 + 2 + 3 + 1 + 0.5 + 0.25, "its edited time");
  eq(spotAtEdited(SEQ, 2.5), { index: 1, offset: 0.5 }, "edited 2.5 is half way through the pause");
  eq(spotAtEdited(SEQ, 999), { index: 7, offset: 0.5 }, "past the end: the end");
  eq(playheadAt(SEQ, { index: 4, offset: 0.25 }), at(6.25, { id: 2, offset: 0.25 }), "a copy shows its own frame");
  eq(playheadAt(SEQ, { index: 1, offset: 0.3 }), at(2, { id: 1, offset: 0.3 }), "in a pause, at its point (the frame it shows: tests/pause-frames-test.ts)");
  eq(playheadAt(SEQ, { index: 6, offset: 0.25 }), at(9, null), "2×: twice as far into the recording");
  console.log("locate: ok");
}

// --- what follows the end of a piece ------------------------------------------------------------
{
  eq(stepAfter(SEQ, 0), { kind: "hold", index: 1 }, "into the pause");
  eq(stepAfter(SEQ, 1), { kind: "continue", index: 2 }, "out of it: on from the frame it held");
  eq(stepAfter(SEQ, 2), { kind: "jump", index: 3 }, "over the cut: a jump");
  eq(stepAfter(SEQ, 3), { kind: "jump", index: 4 }, "into the copy: a jump back");
  eq(stepAfter(SEQ, 4), { kind: "jump", index: 5 }, "out of the copy: back to where it was inserted");
  // Into the 2× stretch: the element waiting there takes over at the new speed. A playing element's speed changed
  // under it froze its picture (40–140 ms, measured), the sound going on.
  eq(stepAfter(SEQ, 5), { kind: "jump", index: 6 }, "into the 2× stretch: handed over, at the new speed");
  eq(stepAfter(SEQ, 7), { kind: "end" }, "the end");
  assert(!continues(SEQ.pieces[5] as never, SEQ.pieces[6]), "a speed change doesn't play on in the same element");
  assert(continues(SEQ.pieces[6] as never, { ...(SEQ.pieces[6] as never as object), start: (SEQ.pieces[6] as { end: number }).end } as never), "the same speed on from its end does");
  eq(nextJump(SEQ, 5), { index: 6, start: SEQ.pieces[6].kind === "media" ? SEQ.pieces[6].start : -1 }, "the standby waits where the 2× stretch starts");
  near(holdFrame(SEQ, 1), 2, "the pause is held on the media before it, which ends at 2");
  console.log("steps: ok");
}

// --- where the standby waits -------------------------------------------------------------------
{
  eq(nextJump(SEQ, 0), { index: 3, start: 5 }, "from the start: past the pause (same frame) to the cut's far side");
  eq(nextJump(SEQ, 2), { index: 3, start: 5 }, "before the cut: its far side");
  eq(nextJump(SEQ, 3), { index: 4, start: 6 }, "before the copy: its start");
  eq(nextJump(SEQ, 4), { index: 5, start: 8 }, "in the copy: back to the recording");
  eq(nextJump(SEQ, 5), { index: 6, start: 8.5 }, "after that, the 2× stretch: on at another speed, handed over");
  eq(nextJump(SEQ, 6), { index: 7, start: 9.5 }, "and out of it, back at 1×");
  eq(nextJump(SEQ, 7), null, "nothing but playing on after that");
  // A pause opening the edit holds the first frame; what follows needs no jump.
  const opening = editSequence([{ start: 1, end: 3 }], placeInsertions([pause(1, 0, 0.5)], [{ start: 0, end: 1 }], 3), rateMap([]));
  near(holdFrame(opening, 0), 1, "a pause opening the edit is held on the first media, which starts at 1");
  eq(stepAfter(opening, 0), { kind: "continue", index: 1 }, "and plays on from it");
  console.log("prefetch: ok");
}

// --- stopped: the element follows the store's playhead, or the store the element --------------------
{
  const el = (currentTime: number, seeking = false) => ({ currentTime, seeking });
  const onRecording = at(5);
  const inPause = at(2, { id: 1, offset: 0.4 });
  // On the recording (`own`), where the player last left the element (`rested`): 5, or nowhere yet (it played).
  eq(stoppedSync(onRecording, onRecording, el(5), 5, true, 5), "stay", "showing it: nothing to do");
  eq(stoppedSync(onRecording, onRecording, el(5.004), 5, true, 5), "stay", "within a seek's rounding");
  eq(stoppedSync(onRecording, at(3), el(3), 5, true, 3), "follow", "moved by the store, the element not: it follows");
  eq(stoppedSync(onRecording, onRecording, el(7), 5, true, 5), "mirror", "the element moved by something else: the store takes its time");
  eq(stoppedSync(onRecording, onRecording, el(5.02), 5, true, null), "mirror", "playback just stopped there: the store takes its time");
  eq(stoppedSync(onRecording, at(3), el(3, true), 5, true, 3), "stay", "still seeking: wait for it");
  // The element waits on the export's frame, not the playhead's own time (lib/stoppedFrame.ts): the playhead at 5.02
  // shows frame 151 at 30 fps, waited on at its middle, 5.0167. Left there, it isn't a time to take: the store keeps
  // the playhead's own.
  const own = at(5.02);
  eq(stoppedSync(own, own, el(5.0167), 5.0167, true, 5.0167), "stay", "on the export's frame: nothing to do");
  // Its frame moved under it (an edit, the media's frame rate read), the element where it was left: it follows.
  eq(stoppedSync(own, own, el(5.0167), 5.05, true, 5.0167), "follow", "the frame moved, the element where it was left: onto it");
  // Inside a pause the frame is the playhead's to say: the element follows it, even with the playhead unmoved
  // (an edit changed the frame it holds), and never takes it out of the pause.
  eq(stoppedSync(inPause, inPause, el(1.9833), 1.95, false, null), "follow", "in a pause, the element elsewhere: back on its frame");
  eq(stoppedSync(inPause, inPause, el(1.95), 1.95, false, 1.95), "stay", "on its frame: nothing to do");
  eq(stoppedSync(at(6.5, { id: 2, offset: 0.5 }), at(6.5, { id: 2, offset: 0.5 }), el(9), 6.5, false, null), "follow", "in a copy too");
  // At the edit's end the element shows its last frame, not the playhead's own time: an edit before it can change
  // that frame without moving the playhead (the review's 26.99 s end, its last frame from 26.9833 to 26.95): follow,
  // never pull the playhead off the end.
  const atEnd = at(26.99);
  eq(stoppedSync(atEnd, atEnd, el(26.9833), 26.95, false, 26.9833), "follow", "at the end, the last frame changed: onto the new one");
  eq(stoppedSync(atEnd, atEnd, el(26.95), 26.95, false, 26.95), "stay", "on it: nothing to do");
  // An element just mounted (the preview mounted again) is at 0: it goes to the playhead, not the playhead to 0.
  eq(stoppedSync(onRecording, null, el(0), 5, true, null), "follow", "a new element follows the playhead");
  eq(stoppedSync(inPause, null, el(0), 1.95, false, null), "follow", "in a pause too, onto its frame");
  eq(stoppedSync(at(0), null, el(0), 0, true, null), "stay", "at the start already: nothing to do");
  assert(samePlayhead(inPause, at(2 + 1e-7, { id: 1, offset: 0.4 + 1e-7 })), "the same playhead to a microsecond");
  assert(!samePlayhead(inPause, at(2, { id: 1, offset: 0.5 })) && !samePlayhead(inPause, at(2)), "another offset, or out of the pause: moved");
  console.log("stopped: ok");
}

// --- a hidden tab's wake-up, Play Around ----------------------------------------------------------
{
  near(wakeIn(SEQ, { index: 1, offset: 0.25 }, 1), 0.75, "the rest of the pause");
  near(wakeIn(SEQ, { index: 1, offset: 0.25 }, 2), 0.375, "at 2× preview speed, half that");
  assert(wakeIn(SEQ, { index: 1, offset: 1 }, 1) >= 0.005, "never zero");
  // A played stretch ending partway through a piece wakes the player at its
  // end, not up to a readout tick later. [5, 8] plays at edited 5–8.
  const in58 = { index: 3, offset: 1 };
  near(wakeIn(SEQ, in58, 1, aroundWindow(5, SEQ.length)), 1, "Play Around ends at 7, inside the piece: its end");
  near(wakeIn(SEQ, in58, 2, aroundWindow(5, SEQ.length)), 0.5, "at 2× preview speed, half that");
  near(wakeIn(SEQ, in58, 1, rangeWindow(5, 9)), 2, "a stretch ending after the piece: the piece's end first");
  near(wakeIn(SEQ, in58, 1, null), 2, "no stretch: the piece's end");
  near(wakeIn(SEQ, { index: 1, offset: 0.25 }, 1, rangeWindow(0, 2.5)), 0.25, "inside a pause");
  near(wakeIn(SEQ, { index: 6, offset: 0.1 }, 1, rangeWindow(9, 9.8)), 0.2, "in a 2× piece edited time still runs at the preview's speed");
  near(wakeIn(SEQ, { index: 7, offset: 0.2 }, 1, rangeWindow(9, 99)), 0.3, "a stretch past the edit ends with it");
  near(wakeIn(SEQ, in58, 1, rangeWindow(2, 5.5)), 0.005, "already past its end: as soon as can be");
  // Hidden, the readout ticks every 250 ms; an end due before the next tick
  // wakes the player at it, and the readout waits for it.
  const first = hiddenWake(SEQ, in58, 1, rangeWindow(5, 6.1), 250);
  assert(first.quiet && Math.abs(first.ms - 100) < 1e-6, `the end first: woken at it, the readout waiting (${JSON.stringify(first)})`);
  eq(hiddenWake(SEQ, in58, 1, aroundWindow(5, SEQ.length), 250), { ms: 250, quiet: false }, "the end later: a readout tick, written");
  eq(hiddenWake(SEQ, { index: 3, offset: 2.9 }, 1, null, 250).quiet, true, "a piece's end (a cut, a jump) counts the same");
  eq(aroundWindow(5, 12), { from: 3, to: 7, loop: false, back: 5 }, "two seconds either side, back to the point");
  eq(aroundWindow(1, 12), { from: 0, to: 3, loop: false, back: 1 }, "not before the start");
  eq(aroundWindow(11, 12), { from: 9, to: 12, loop: false, back: 11 }, "nor past the end");
  console.log("wake and play around: ok");
}

// --- a played stretch's end (Play Range, Play Around) ---------------------------------------------
{
  // Copy to Start: [6, 7] of a 10 s recording plays first, then the recording from 0.
  const startCopy = editSequence(getKeepRanges([], 10), placeInsertions([copyInsertion(3, 0, { start: 6, end: 7 })], [], 10), rateMap([]));
  eq(stepAfter(startCopy, 0), { kind: "jump", index: 1 }, "out of the copy: a jump");
  // Play Range on the copy ends right where that jump starts: round again from
  // the copy's start, decided at the copy's end, before anything moves on (and
  // hands playback to the other element only to undo it).
  const range = rangeWindow(0, 1);
  eq(windowEnd(startCopy, range, 1), { kind: "loop", from: { index: 0, offset: 0 } }, "Play Range on a copy before a jump: round again");
  eq(windowEnd(startCopy, range, 0.9995), { kind: "loop", from: { index: 0, offset: 0 } }, "within a millisecond of its end");
  eq(windowEnd(startCopy, range, 0.99), null, "short of its end: plays on");
  eq(windowEnd(startCopy, null, 1), null, "no stretch: plays on");
  eq(windowEnd(startCopy, { from: 0, to: 1, loop: false, back: 0.5 }, 1), { kind: "stop", back: { index: 0, offset: 0.5 } }, "once: stop, back");

  // Stretches reaching the edit's end: the playhead gets no further than its
  // last piece's end, which is where they end.
  near(startCopy.length, 11, "the edit with the copy");
  eq(windowEnd(startCopy, aroundWindow(10.5, startCopy.length), 11), { kind: "stop", back: { index: 1, offset: 9.5 } }, "Play Around at the end: back to its point");
  eq(windowEnd(startCopy, rangeWindow(9, 11), 11), { kind: "loop", from: { index: 1, offset: 8 } }, "a range up to the end: round again");
  eq(windowEnd(startCopy, { from: 9, to: 20, loop: true }, 11), { kind: "loop", from: { index: 1, offset: 8 } }, "one an edit cut short: ends at the end");
  eq(windowEnd(startCopy, { from: 12, to: 20, loop: true }, 11), { kind: "stop", back: { index: 1, offset: 10 } }, "no room left to go round: stop");
  eq(windowEnd(SEQ, aroundWindow(1, SEQ.length), 2.9), null, "in the middle: plays on");
  console.log("played stretches: ok");
}

// --- a pause's clock, and the speed changing under it ----------------------------------------------
{
  const clock = { from: 0.2, startedAt: 1000, rate: 1 };
  near(holdOffset(clock, 1500), 0.7, "half a second on");
  near(holdOffset(clock, 900), 0.2, "never before it started");
  assert(holdAtRate(clock, 1500, 1) === clock, "same speed: the same clock");
  const faster = holdAtRate(clock, 1500, 2);
  near(holdOffset(faster, 1500), 0.7, "the speed changing doesn't move the playhead");
  near(holdOffset(faster, 1600), 0.9, "from then on, twice as fast (not 1.4: the time held before at 1×)");
  near(holdOffset(holdAtRate(faster, 1800, 0.5), 2000), 1.4, "and slower again");
  // Media that ran past its end before the player saw it end: the pause after it starts that far in, so it ends
  // when it would have, not a tick late.
  const piece = { kind: "media" as const, start: 2, end: 3, rate: 1, insertion: null, at: 2, length: 1 };
  near(mediaOverrun(piece, 3.012), 0.012, "12 ms past its end: 12 ms into the pause");
  near(mediaOverrun({ ...piece, rate: 2, length: 0.5 }, 3.012), 0.006, "at 2×, half that in edited time");
  near(mediaOverrun(piece, 2.997), 0, "short of its end (within the player's tolerance): none");
  console.log("hold clock: ok");
}

// --- whose room tone plays: the pause the playhead is in, from the element showing it ---------------
{
  const playingIn = (id: number, videoEl: string | null = "shown") => ({ playing: true, insertPlayhead: { id, offset: 0.3 }, videoEl });
  eq(heldPause(PLACED, playingIn(1), "shown")?.id, 1, "in a pause, playing: its room tone");
  eq(heldPause(PLACED, playingIn(2), "shown"), null, "in a copy: the recording plays, no room tone");
  eq(heldPause(PLACED, playingIn(1), "standby"), null, "not from the standby element too (twice as loud as the export)");
  eq(heldPause(PLACED, { ...playingIn(1), playing: false }, "shown"), null, "stopped: none");
  eq(heldPause(PLACED, { playing: true, insertPlayhead: null, videoEl: "shown" }, "shown"), null, "on the recording: none");
  eq(heldPause(PLACED, playingIn(99), "shown"), null, "one that's gone: none");
  // Where the preview's audio starts: wherever playback starts, a pause included (no `play` event there).
  const stopped = { playing: false, videoEl: "shown" };
  const playing = { playing: true, videoEl: "shown" };
  assert(startsShowing(playing, stopped, "shown"), "playback starting (in a pause too): the shown element's audio starts");
  assert(!startsShowing(playing, stopped, "standby"), "not the standby's");
  assert(!startsShowing(playing, playing, "shown") && !startsShowing(stopped, playing, "shown"), "playing on, or stopping: nothing starts");
  assert(startsShowing({ playing: true, videoEl: "standby" }, playing, "standby"), "handed over at a jump: the standby's starts");
  console.log("pause room tone: ok");
}

// --- a pause's room tone: as the export plays it, faded in and out, never a step -------------------
{
  const toneAt = (point: number) => point / 10;
  eq(holdTone(SEQ, { index: 1, offset: 0.25 }, toneAt), { level: 0.2, left: 0.75 }, "the rest of the pause, at the level of its frame");
  eq(holdTone(SEQ, { index: 1, offset: 0.25 }, () => null).level, 0, "pauses without room tone: silence");
  // A pause either side of a cut: one run, held on one frame, played (and faded) as one.
  const cut = [{ start: 2, end: 4 }];
  const run = editSequence(getKeepRanges(cut, 10), placeInsertions([pause(1, 2, 1), pause(2, 4, 0.5)], cut, 10), rateMap([]));
  const [held] = exportRanges(run, toneAt);
  eq(holdTone(run, { index: 1, offset: 0.25 }, toneAt), { level: held.holdAfter!.tone, left: held.holdAfter!.seconds - 0.25 }, "no fade between them: the run's end");
  eq(holdTone(run, { index: 2, offset: 0.25 }, toneAt), { level: held.holdAfter!.tone, left: 0.25 }, "the second: the same level");
  // A pause after a copy holds the copy's last frame: its level, not the anchor's.
  const afterCopy = editSequence(getKeepRanges([], 10), placeInsertions([copyInsertion(2, 8, { start: 6, end: 7 }), pause(3, 8, 1)], [], 10), rateMap([]));
  const copyRange = exportRanges(afterCopy, toneAt)[1];
  eq(holdTone(afterCopy, { index: 2, offset: 0 }, toneAt).level, copyRange.holdAfter!.tone, "the export's level: the frame it holds");
  near(copyRange.holdAfter!.tone!, 0.7, "the copy's end, 7");

  // Its levels from now (audio clock): up over the fade, held, down over the last fade, ending with it.
  const levels = fillLevels(10, { tone: 0.5, end: 11 });
  eq(levels.map((p) => p.level), [0.5, 0.5, 0], "up, held, down");
  near(levels[0].at, 10 + HOLD_RAMP_S, "faded in");
  near(levels[1].at, 11 - HOLD_RAMP_S, "faded out from its last fade…");
  near(levels[2].at, 11, "…to silence as it ends (scheduled ahead: no late tick to wait for)");
  // Nearer its end than a fade: down by its end, from wherever the level is.
  const ending = fillLevels(10, { tone: 0.5, end: 10.004 });
  eq(ending.map((p) => p.level), [0], "inside the last fade: down");
  near(ending[0].at, 10.004, "by the end");
  assert(fillLevels(10, { tone: 0.5, end: 9.99 })[0].at > 10, "over (by the store, not yet by the audio clock): still a ramp");
  // Out of a pause (stopped in one, or it's over): silence, ramped to. A step clicks.
  const off = fillLevels(10, null);
  eq(off.map((p) => p.level), [0], "silence");
  near(off[0].at, 10 + HOLD_RAMP_S, "over a fade, not at once");

  // Its end on the audio clock: pinned. The clock moves a callback (~21 ms) at a time, the player's runs on:
  // a second tick between two steps sees less time left at the same audio time.
  const pinned = holdEnd(null, 10, 1, 5000);
  near(pinned.at, 11, "first seen: now + what's left");
  assert(holdEnd(pinned, 10, 0.984, 5000) === pinned, "the next tick, same audio time, same end: kept (worked out afresh, 16 ms early, the fade is cut short)");
  assert(holdEnd(pinned, 10.0213, 0.968, 5000) === pinned, "and on the next step, earlier again: kept");
  near(holdEnd(pinned, 10.0213, 0.984, 5000).at, 11.0053, "a step that puts it later: moved later (the latest is a step behind the least)");
  near(fillLevels(10.99, { tone: 0.5, end: holdEnd(pinned, 10.99, 0.003, 5000).at })[0].at, 11, "in its last fade: still down to the pinned end, a full fade");
  assert(holdEnd(pinned, 10.995, 0.02, 5000) === pinned, "nor later once its fade has begun: no fade back up");
  near(holdEnd(pinned, 10.2, 0.3, 5300).at, 10.5, "the end moved (a seek, the speed): pinned again");
  near(holdEnd(pinned, 12, 0.6, 5000).at, 12.6, "the audio clock stood still (suspended), then went on: pinned again");
  console.log("pause room tone levels: ok");
}

// --- the playhead after an edit changes the pause or copy it's in ---------------------------------
{
  // Carried as the history carries it, the markers with it: the edit's own word first (lib/insertionCarry.ts).
  const { carryEach, editCarry, intoPieces } = await import("../lib/insertionCarry");
  type Head = ReturnType<typeof at>;
  const p1 = pause(1, 2, 1);
  const c2 = copyInsertion(2, 8, { start: 6, end: 7 });
  const list = [p1, c2];
  const after = (head: Head, next: Insertion[], carry?: ReturnType<typeof carryEach>) =>
    playheadAfterEdit(head, list, next, editCarry(list, next, carry));
  /** The playhead is `want`, give or take a float's last digits. */
  const lands = (got: Head | null, want: Head, msg: string) => {
    assert(got, `${msg}: it stood`);
    eq(got.insertPlayhead?.id ?? null, want.insertPlayhead?.id ?? null, `${msg} (inside)`);
    near(got.insertPlayhead?.offset ?? 0, want.insertPlayhead?.offset ?? 0, `${msg} (offset)`);
    near(got.currentTime, want.currentTime, `${msg} (frame)`);
  };
  assert(after(at(3), []) === null, "on the recording: stands");
  assert(playheadAfterEdit(at(2, { id: 1, offset: 0.4 }), list, list, editCarry(list, list)) === null, "nothing changed: stands");
  assert(after(at(2, { id: 1, offset: 0.4 }), [p1, { ...c2, at: 9 }]) === null, "another one changed: stands");
  eq(after(at(2, { id: 1, offset: 0.4 }), [c2]), at(2), "its pause gone (undone, deleted): on the frame it held");
  eq(after(at(6.5, { id: 2, offset: 0.5 }), [p1]), at(8), "its copy gone: at the copy's anchor, not in its source");
  eq(after(at(2, { id: 1, offset: 0.8 }), [{ ...p1, duration: 0.5 }, c2]), at(2, { id: 1, offset: 0.5 }), "its pause shortened: kept inside it");
  // A copy that plays something else now (re-trimmed, re-sped, an undo): on the second it showed, as a marker there is.
  lands(after(at(6.5, { id: 2, offset: 0.5 }), [p1, copyInsertion(2, 8, { start: 6.2, end: 7 })]), at(6.5, { id: 2, offset: 0.3 }), "its copy re-trimmed: still on second 6.5");
  lands(after(at(6.9, { id: 2, offset: 0.9 }), [p1, copyInsertion(2, 8, { start: 6, end: 7 }, 2)]), at(6.9, { id: 2, offset: 0.45 }), "its copy sped up: on second 6.9, sooner");
  eq(after(at(6.5, { id: 2, offset: 0.5 }), [p1, copyInsertion(2, 8, { start: 6.6, end: 7 })]), at(6.6, { id: 2, offset: 0 }), "trimmed past it: at the edge");
  // Split (its head at 2×): on the piece that plays its second, a new id, where the edit's carry puts it.
  const head = copyInsertion(2, 8, { start: 6, end: 6.5 }, 2);
  const tail = copyInsertion(3, 8, { start: 6.5, end: 7 });
  const split = carryEach(new Map([[2, intoPieces(c2, [head, tail])]]));
  lands(after(at(6.7, { id: 2, offset: 0.7 }), [p1, head, tail], split), at(6.7, { id: 3, offset: 0.2 }), "split: on the piece playing second 6.7");
  // Moved into another pause: in that one, on its frame.
  const moved = pause(5, 4.5, 1);
  const into5 = carryEach(new Map([[1, (offset: number) => ({ id: 5, offset })]]));
  eq(after(at(2, { id: 1, offset: 0.4 }), [moved, c2], into5), at(4.5, { id: 5, offset: 0.4 }), "moved: in the pause that plays it now");
  console.log("playhead after an edit: ok");
}

// --- an element at its media's end isn't played ---------------------------------------------------
{
  assert(startable({ paused: true, ended: false }), "paused: play it");
  assert(!startable({ paused: false, ended: false }), "playing already");
  // Played at its end, an element starts the recording over from 0:00 — with the edit's playhead held at its end.
  assert(!startable({ paused: true, ended: true }), "at its media's end (a sliver of picture past the sound): not played");
  console.log("startable: ok");
}

// --- entering playback: seek the element there, or let it play on ---------------------------------
{
  assert(!seekToEnter(5.01, 5, null, 1), "within a seek's rounding: no seek");
  assert(seekToEnter(5.3, 5, null, 1), "elsewhere, paused: seek");
  // The store played it from 5 inside the click 30 ms ago; it moved 20 ms at once, then ran: 0.05 on. Plays on.
  assert(!seekToEnter(5.05, 5, 0.03, 1), "playing on from there since the click: no seek (the start heard once)");
  assert(!seekToEnter(5.1, 5, 0.03, 2), "at 2×, twice as far");
  // Played from somewhere else (Play Range from just before the playhead: the store played it where it was).
  assert(seekToEnter(5.33, 5, 0.03, 1), "further on than it could have played: seek");
  assert(seekToEnter(4.9, 5, 0.03, 1), "behind: seek");
  // How long it may have played on, by why playback (re)starts: since the store played it (playback starting),
  // since the playhead was last written from it (the edit changed under it); a seek, not at all.
  eq(playedSince("start", true, 1000, null, 1030), 0.03, "starting: since the store played it");
  eq(playedSince("edit", true, null, 1000, 1033), 0.033, "an edit: since the playhead was last written");
  eq(playedSince("seek", true, 1000, 1000, 1030), null, "a seek: the element is seeked, however close");
  eq(playedSince("start", false, 1000, 1000, 1030), null, "not playing: nothing played on");
  eq(playedSince("start", true, null, 1000, 1030), null, "the start not seen: nothing to go by");
  // A step back of 80 ms within a quarter second of pressing play: seeked (it was left playing on).
  assert(seekToEnter(5.08, 5, playedSince("seek", true, 1000, null, 1150), 1), "a small step back just after play: seeked");
  // An edit at 2×: a tick's 33 ms of media played since the playhead was written: left to play (it was seeked back).
  assert(!seekToEnter(5.033, 5, playedSince("edit", true, null, 1000, 1016.7), 2), "an edit at 2×: plays on");
  console.log("entering playback: ok");
}

// --- a seek playback goes on from lands on the frame holding its time --------------------------------
{
  // A browser truncates a seek to microseconds; frames' times are rounded. Frame 234 at 30 fps starts at
  // 7.8 s: its time in microseconds rounds to 7800000, while 7.8 seeks to 7799999 (the double's below it).
  const truncate = (t: number) => Math.trunc(t * 1e6);
  const frameUs = (k: number) => Math.round((k / 30) * 1e6);
  let before = 0;
  for (let k = 1; k < 2000; k++) {
    const start = k / 30;
    if (truncate(start) < frameUs(k)) before++;
    assert(truncate(frameSeekTime(start)) >= frameUs(k), `frame ${k}: the seek lands in it`);
    assert(truncate(frameSeekTime(start)) < frameUs(k + 1), `frame ${k}: not in the next`);
  }
  assert(before > 0, `a seek right onto a frame's start lands before it (${before} of 1999 frames)`);
  near(frameSeekTime(3) - 3, FRAME_SEEK_NUDGE_S, "a microsecond on", 1e-12);
  console.log(`seeks: ok (${before} frame starts would have shown the frame before)`);
}

console.log("ALL SEQUENCE PLAYBACK TESTS PASSED");
