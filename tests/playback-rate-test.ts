import {
  applyPlaybackRate,
  DEFAULT_PLAYBACK_RATE,
  FASTEST_PLAYBACK_RATE,
  formatPlaybackRate,
  formatPlaybackRateNumber,
  PLAYBACK_RATES,
  playbackRateIndex,
  playbackRateLandmark,
  playbackTempo,
  SLOWEST_PLAYBACK_RATE,
  snapPlaybackRate,
  stepPlaybackRate,
} from "../lib/playbackRate";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

// Offered speeds are sorted, and normal speed sits mid-track with the same
// number of stops either side (the speed control is laid out around it).
assert(
  PLAYBACK_RATES.every((r, i) => i === 0 || r > PLAYBACK_RATES[i - 1]),
  "rates ascending"
);
const normalAt = PLAYBACK_RATES.indexOf(DEFAULT_PLAYBACK_RATE as never);
assert(normalAt >= 0, "1× offered");
assert(normalAt === PLAYBACK_RATES.length - 1 - normalAt, "1× is the middle stop");
assert(SLOWEST_PLAYBACK_RATE === 0.25 && FASTEST_PLAYBACK_RATE === 2, "range ends");
assert(
  [0.25, 0.5, 0.75].every((r) => PLAYBACK_RATES.includes(r as never)),
  "the slow speeds asked for are offered"
);

// Stepping walks the grid and stops at either end.
assert(stepPlaybackRate(1, -1) === 0.75, "1 → 0.75");
assert(stepPlaybackRate(0.75, -1) === 0.5, "0.75 → 0.5");
assert(stepPlaybackRate(0.25, -1) === 0.25, "slowest stays");
assert(stepPlaybackRate(1, 1) === 1.25, "1 → 1.25");
assert(stepPlaybackRate(1.5, 1) === 2, "1.5 → 2");
assert(stepPlaybackRate(2, 1) === 2, "fastest stays");

// Off-grid rates step to the next offered speed in that direction.
assert(stepPlaybackRate(0.6, 1) === 0.75, "0.6 up → 0.75");
assert(stepPlaybackRate(0.6, -1) === 0.5, "0.6 down → 0.5");

// Snapping lands on the nearest stop; ties go toward normal; junk → 1×.
assert(snapPlaybackRate(0.1) === 0.25, "snap below range");
assert(snapPlaybackRate(16) === 2, "snap above range");
assert(snapPlaybackRate(0.6) === 0.5, "0.6 → 0.5");
assert(snapPlaybackRate(0.7) === 0.75, "0.7 → 0.75");
assert(snapPlaybackRate(1.75) === 1.5, "1.75 (a tie) → 1.5, toward normal");
assert(snapPlaybackRate(0.375) === 0.5, "0.375 (a tie) → 0.5, toward normal");
assert(snapPlaybackRate(NaN) === 1, "NaN → 1");
assert(snapPlaybackRate(Infinity) === 1, "Infinity → 1");
assert(
  PLAYBACK_RATES.every((r, i) => snapPlaybackRate(r) === r && playbackRateIndex(r) === i),
  "offered speeds snap to themselves"
);

// Which side of normal, and the landmarks the on-screen readout names.
assert(playbackTempo(0.5) === "slow", "0.5 is slow");
assert(playbackTempo(1) === "normal", "1 is normal");
assert(playbackTempo(1.25) === "fast", "1.25 is fast");
assert(playbackRateLandmark(0.25) === "slowest", "0.25 is the slowest");
assert(playbackRateLandmark(1) === "normal", "1 is normal");
assert(playbackRateLandmark(2) === "fastest", "2 is the fastest");
assert(playbackRateLandmark(0.75) === null, "0.75 is no landmark");

// Formatting drops trailing zeros and follows the locale's decimal mark.
assert(formatPlaybackRate(1) === "1×", "1×");
assert(formatPlaybackRate(0.25) === "0.25×", "0.25×");
assert(formatPlaybackRate(1.5) === "1.5×", "1.5×");
assert(formatPlaybackRate(0.5, "de") === "0,5×", "German decimal comma");
assert(formatPlaybackRate(0.75, "fr") === "0,75×", "French decimal comma");
assert(formatPlaybackRate(1.25, "ja") === "1.25×", "Japanese decimal point");
assert(formatPlaybackRateNumber(2, "sv") === "2", "whole numbers stay bare");

// Applied to an element: the default (kept over a reload) and pitch always; its speed only while it's paused. A
// playing element's speed changed under it froze its picture (42–62 ms, a Mac at 120 Hz): the preview's player
// hands playback over to its other element at the new speed instead (lib/respeed.ts).
{
  const media = (paused: boolean) => ({ paused, playbackRate: 1, defaultPlaybackRate: 1, preservesPitch: false }) as unknown as HTMLMediaElement;
  const still = media(true);
  applyPlaybackRate(still, 2);
  assert(still.playbackRate === 2 && still.defaultPlaybackRate === 2 && still.preservesPitch, "paused: at once");
  const playing = media(false);
  applyPlaybackRate(playing, 2);
  assert(playing.playbackRate === 1, "playing: not changed under it");
  assert(playing.defaultPlaybackRate === 2 && playing.preservesPitch, "(its default and pitch still)");
}

console.log("playback-rate: ok");
