/**
 * Crash-report scrubbing (lib/sentry.ts): user paths and media filenames are
 * redacted, and scrubbing stays linear — it runs on every breadcrumb string.
 * Run: bun tests/sentry-scrub-test.ts
 */
import { scrubText } from "../lib/sentry";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

{
  const cases: [string, string][] = [
    ["Could not parse interview.srt", "Could not parse <filename>"],
    ["open /Users/alice/Movies/a.mp4 failed", "open /Users/<user>/Movies/<filename> failed"],
    ["C:\\Users\\bob\\x", "C:\\Users\\<user>\\x"],
    ["read 'my talk.mov'", "read '<filename>'"],
    ["blob:app://localhost/1234 gone", "<url> gone"],
    ["no media here.ts", "no media here.ts"],
  ];
  for (const [input, expected] of cases) {
    const actual = scrubText(input);
    assert(actual === expected, `scrub ${JSON.stringify(input)} -> ${JSON.stringify(actual)}`);
  }
  console.log("scrub: ok");
}

{
  // A long token with no extension used to take ~1s per 20k chars (quadratic).
  const long = "a.".repeat(100_000);
  const started = performance.now();
  scrubText(long);
  const elapsed = performance.now() - started;
  assert(elapsed < 1_000, `scrubbing 200k chars took ${elapsed.toFixed(0)}ms (ReDoS?)`);
  console.log("scrub redos: ok");
}

console.log("ALL SENTRY SCRUB TESTS PASSED");
