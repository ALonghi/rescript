/**
 * A retake audition in the preview (lib/retakeAudition.ts): the recording
 * played over the audition's own skips to its end, the edit's cuts skipped
 * as the preview always did.
 * Run: bun tests/retake-audition-test.ts
 */
import { auditionDue, auditionStep } from "../lib/retakeAudition";
import type { RetakePreview } from "../lib/store";

function eq(a: unknown, b: unknown, msg: string) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  if (x !== y) throw new Error(`${msg}: ${x} vs ${y}`);
}

// --- where an audition goes from where it is --------------------------------------------------------
{
  // "As if cut": [4.25, 7.75] over the stumble [5, 6]; the edit cuts [8, 9] and [6, 6.5] (inside the skip's end).
  const result: RetakePreview = { id: "r", mode: "result", start: 4.25, end: 7.75, skip: [{ start: 5, end: 6 }] };
  const cuts = [
    { start: 6, end: 6.5 },
    { start: 8, end: 9 },
  ];
  eq(auditionStep(4.5, result, cuts), { to: null, stop: false }, "before the skip: plays on");
  eq(auditionStep(5.2, result, []), { to: 6.001, stop: false }, "in the skip: just past it");
  eq(auditionStep(5.2, result, cuts), { to: 6.501, stop: false }, "past the skip, into a cut: past that too, in one seek");
  eq(auditionStep(7.75, result, cuts), { to: null, stop: true }, "at its end: over");
  eq(auditionStep(6.2, result, cuts), { to: 6.501, stop: false }, "in a cut of the edit: past it");

  // A skip running to the audition's end: past it is its end.
  const toEnd: RetakePreview = { ...result, end: 6 };
  eq(auditionStep(5.5, toEnd, cuts), { to: 6.001, stop: true }, "a skip reaching its end: over there");

  // Over (the store cleared it): only the edit's cuts are skipped.
  eq(auditionStep(8.5, null, cuts), { to: 9.001, stop: false }, "no audition: the cut skip only");
  eq(auditionStep(7.9, null, cuts), { to: null, stop: false }, "(outside a cut: nothing)");
  console.log("audition step: ok");
}

// --- when a hidden tab steps it next -----------------------------------------------------------------
{
  // A hidden tab has no animation frames: the player wakes on a timer, at most every 250 ms for the readout. An
  // audition there was woken at that pace only (or at the edit's own piece ends), so its stumble played for up to
  // 250 ms before the skip, and it ran on that long past its end. Now: at the skip, the cut, or its end.
  const result: RetakePreview = { id: "r", mode: "result", start: 4.25, end: 7.75, skip: [{ start: 5, end: 6 }] };
  const near = (a: number, b: number, msg: string) => {
    if (Math.abs(a - b) > 1e-9) throw new Error(`${msg}: ${a} vs ${b}`);
  };
  near(auditionDue(4.9, result, [], 1), 0.1, "the skip starts in 0.1 s");
  near(auditionDue(4.9, result, [], 2), 0.05, "at 2×, half that");
  near(auditionDue(6.5, result, [{ start: 6.6, end: 7 }], 1), 0.1, "a cut of the edit next");
  near(auditionDue(7.5, result, [], 1), 0.25, "its end next");
  near(auditionDue(5.5, result, [], 1), 0, "inside the skip: now");
  near(auditionDue(7.75, result, [], 1), 0, "at its end: now");
  near(auditionDue(8.2, null, [{ start: 8, end: 9 }], 1), 0, "over, inside a cut: now");
  if (auditionDue(9.5, null, [{ start: 8, end: 9 }], 1) !== Infinity) throw new Error("over, nothing ahead: never (the readout's tick)");
  console.log("audition wake: ok");
}

console.log("ALL RETAKE AUDITION TESTS PASSED");
