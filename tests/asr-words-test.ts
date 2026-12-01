/**
 * The pure pieces of the transcription worker: mapping ASR output onto the
 * media timeline (lib/asrWords.ts) and giving each word a speaker
 * (assignSpeakers in lib/diarize.ts).
 */
import { wordsFromChunks, wordsFromParakeet } from "../lib/asrWords";
import { assignSpeakers, type DiarizationSegment } from "../lib/diarize";
import type { Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// Whisper chunks: shifted by the segment offset, blanks dropped, ids sequential.
{
  const words = wordsFromChunks(
    [
      { text: " Hello", timestamp: [0.5, 0.9] },
      { text: "   ", timestamp: [0.9, 1.0] },
      { text: " world", timestamp: [1.0, 1.4] },
    ],
    10,
    5,
    0
  );
  assert(words.length === 2, "blank chunk dropped");
  assert(words[0].text === "Hello" && words[1].text === "world", "text trimmed");
  assert(near(words[0].start, 10.5) && near(words[0].end, 10.9), "offset applied");
  assert(words[0].id === 0 && words[1].id === 1, "ids sequential");
  assert(words.every((w) => w.speaker === 0 && !w.deleted), "defaults");
  console.log("whisper chunks mapped: ok");
}

// An end past the slice is a missing timestamp, not a long word: fall back to a
// nominal length, bounded by the next word.
{
  const [last] = wordsFromChunks([{ text: "end", timestamp: [2, 29.98] }], 0, 3, 0);
  assert(near(last.start, 2) && near(last.end, 2.5), `fallback length (got ${last.end})`);

  const [first] = wordsFromChunks(
    [
      { text: "a", timestamp: [1, null] },
      { text: "b", timestamp: [1.2, 1.5] },
    ],
    0,
    3,
    0
  );
  assert(near(first.end, 1.2), `missing end bounded by the next word (got ${first.end})`);
  console.log("whisper missing ends: ok");
}

// Clamped to the media duration, and never shorter than 20 ms.
{
  const words = wordsFromChunks([{ text: "late", timestamp: [1, 2] }], 9.5, 5, 10);
  assert(near(words[0].start, 10), "start clamped to duration");
  assert(near(words[0].end, 10.02), "minimum length after clamp");
  const [zero] = wordsFromChunks([{ text: "x", timestamp: [1, 1] }], 0, 5, 0);
  assert(near(zero.end - zero.start, 0.02), "zero-length word widened");
  console.log("whisper clamping: ok");
}

// Parakeet words: same mapping, with a small tolerance past the slice end.
{
  const words = wordsFromParakeet(
    [
      { text: " hi", start_time: 0.2, end_time: 0.5 },
      { text: "", start_time: 0.5, end_time: 0.6 },
      { text: "there", start_time: 0.6, end_time: 2.03 },
    ],
    4,
    2,
    0
  );
  assert(words.length === 2 && words[0].text === "hi", "blank dropped, trimmed");
  assert(near(words[0].start, 4.2) && near(words[0].end, 4.5), "offset applied");
  assert(near(words[1].end, 6), "end within tolerance clamped to the slice");

  const [bad] = wordsFromParakeet([{ text: "x", start_time: 1, end_time: NaN }], 0, 3, 0);
  assert(near(bad.end, 1.5), "non-finite end falls back to a nominal length");
  console.log("parakeet words mapped: ok");
}

// Speakers: the segment containing each word's midpoint, else the nearest;
// pyannote ids renumbered in order of first appearance; id 0 is not a speaker.
{
  const word = (start: number, end: number): Word => ({
    id: 0,
    text: "w",
    start,
    end,
    speaker: -1,
    deleted: false,
  });
  const seg = (id: number, start: number, end: number): DiarizationSegment => ({
    id,
    start,
    end,
    confidence: 0.9,
  });

  const words = [word(0, 1), word(1.2, 1.8), word(5, 6), word(9.4, 9.6)];
  assignSpeakers(words, [seg(3, 0, 2), seg(0, 2, 4), seg(7, 4, 7), seg(3, 7, 9)]);
  assert(
    words.map((w) => w.speaker).join() === "0,0,1,0",
    `speakers ${words.map((w) => w.speaker).join()}`
  );

  const silent = [word(0, 1)];
  assignSpeakers(silent, [seg(0, 0, 5)]);
  assert(silent[0].speaker === 0, "no speech segments → single speaker");
  console.log("assign speakers: ok");
}

console.log("ALL ASR WORDS TESTS PASSED");
