/**
 * The parallel check's plan and report (scripts/check/plan.mjs,
 * scripts/check/report.mjs): which steps run, what waits for what, the
 * scheduling rule, and what gets printed.
 * Run: bun tests/check-plan-test.ts
 */
import {
  buildSteps,
  checkSteps,
  DEFAULT_COST,
  MAX_BUDGET_MB,
  memoryBudget,
  nextStep,
  selectSteps,
  slotCount,
  startOrder,
  STEP_COSTS,
  testFiles,
} from "../scripts/check/plan.mjs";
import { costNotes, formatDuration, report, rerunCommand } from "../scripts/check/report.mjs";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const eq = (a: unknown, b: unknown, message: string) =>
  assert(JSON.stringify(a) === JSON.stringify(b), `${message}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

type Step = ReturnType<typeof checkSteps>[number];
const step = (name: string, more: Partial<Step> = {}): Step => ({
  name,
  cmd: ["bun", name],
  needs: [],
  mb: 100,
  seconds: 1,
  ...more,
});

const scripts = {
  lint: "eslint",
  test: "bun scripts/check.mjs test:",
  "test:one": "bun tests/a-test.ts && bun tests/b-test.ts",
  "test:two": "bun tests/c-test.ts&&bun tests/b-test.ts",
  "test:helpers": "bun tests/audioSynth.ts && bun tests/a-test.tsx",
  "check:file-length": "bun scripts/check-file-length.mjs",
};

// The registry: test files named in test:* scripts, with the script naming them.
{
  eq(
    testFiles(scripts),
    [
      { file: "tests/a-test.ts", group: "test:one" },
      { file: "tests/b-test.ts", group: "test:one" },
      { file: "tests/c-test.ts", group: "test:two" },
      { file: "tests/b-test.ts", group: "test:two" },
    ],
    "only bun tests/*-test.ts in test:* scripts"
  );
}

// `check`: file length, lint, both typechecks, each test once; nothing waits.
{
  const steps = checkSteps(scripts);
  eq(
    steps.map((s) => s.name),
    ["file-length", "lint", "typecheck:web", "typecheck:electron", "tests/a-test.ts", "tests/b-test.ts", "tests/c-test.ts"],
    "check steps"
  );
  assert(steps.every((s) => s.needs.length === 0), "check steps are independent");
  eq(steps.find((s) => s.name === "tests/c-test.ts")?.cmd, ["bun", "tests/c-test.ts"], "a test runs as bun <file>");
  eq(steps.find((s) => s.name === "lint")?.cmd, ["bun", "run", "--silent", "lint"], "lint runs the package script");
  eq(steps.find((s) => s.name === "tests/b-test.ts")?.group, "test:one", "a test listed twice keeps its first group");
  const lint = steps.find((s) => s.name === "lint")!;
  eq([lint.mb, lint.seconds], [STEP_COSTS.lint.mb, STEP_COSTS.lint.seconds], "measured cost");
  const light = steps.find((s) => s.name === "tests/a-test.ts")!;
  eq([light.mb, light.seconds], [DEFAULT_COST.mb, DEFAULT_COST.seconds], "default cost");
}

// `check:build`: the web build waits for both typechecks and skips Next's own.
{
  const steps = buildSteps();
  const next = steps.find((s) => s.name === "build:next")!;
  eq(next.needs, ["typecheck:web"], "web build after the web typecheck");
  eq(next.env, { RESCRIPT_TYPECHECKED: "1" }, "web build skips its type pass");
  eq(steps.find((s) => s.name === "build:electron")?.needs, [], "electron bundle runs alongside");
  eq(rerunCommand(next), "RESCRIPT_TYPECHECKED=1 bun run --silent build", "rerun with the env");
}

// Filters: by name or group, plus what the matches need; a filter matching nothing is reported.
{
  const all = checkSteps(scripts);
  eq(selectSteps(all, []).steps.length, all.length, "no filter: everything");
  eq(selectSteps(all, ["typecheck"]).steps.map((s) => s.name), ["typecheck:web", "typecheck:electron"], "by name");
  eq(selectSteps(all, ["test:one"]).steps.map((s) => s.name), ["tests/a-test.ts", "tests/b-test.ts"], "by group");
  eq(selectSteps(all, ["test:"]).steps.length, 3, "every test");
  eq(selectSteps(all, ["lint", "nope"]).unmatched, ["nope"], "unmatched filter");
  eq(selectSteps(buildSteps(), ["build:next"]).steps.map((s) => s.name), ["typecheck:web", "build:next"], "needs come along");
}

// Start order: file length first, then longest first.
{
  const order = startOrder([step("a", { seconds: 1 }), step("file-length", { seconds: 0 }), step("b", { seconds: 9 }), step("c", { seconds: 3 })]);
  eq(order.map((s) => s.name), ["file-length", "b", "c", "a"], "start order");
}

// Pool size and memory budget.
{
  eq(slotCount(12), 12, "one slot per core");
  eq(slotCount(12, 3), 3, "--jobs wins");
  eq(slotCount(0), 1, "at least one");
  eq(memoryBudget({ totalMB: 31_000 }), MAX_BUDGET_MB, "capped on a big machine");
  eq(memoryBudget({ totalMB: 31_000, cgroupMB: [8192] }), 6144, "MemoryMax=8G");
  eq(memoryBudget({ totalMB: 31_000, cgroupMB: [16_384, 4096] }), 3072, "tightest cgroup");
  eq(memoryBudget({ totalMB: 4000 }), 3000, "small machine");
}

// The scheduling rule.
{
  const results = new Map<string, "passed" | "failed" | "skipped">();
  const limits = { slots: 2, budgetMB: 1000 };
  const a = step("a", { mb: 600 });
  const b = step("b", { mb: 600 });
  const c = step("c", { mb: 300 });
  eq(nextStep([a, b, c], { running: [], results }, limits), { start: a }, "first in order");
  eq(nextStep([b, c], { running: [a], results }, limits), { start: c }, "a smaller one goes ahead of one that doesn't fit");
  eq(nextStep([b], { running: [a], results }, limits), null, "waits for memory");
  eq(nextStep([c], { running: [a, b], results }, limits), null, "waits for a slot");
  const huge = step("huge", { mb: 5000 });
  eq(nextStep([huge], { running: [], results }, limits), { start: huge }, "bigger than the budget: runs alone");
  eq(nextStep([huge], { running: [c], results }, limits), null, "…but not alongside anything");

  const build = step("build", { needs: ["tc"] });
  eq(nextStep([build, c], { running: [step("tc")], results }, limits), { start: c }, "waits for its needs, others go ahead");
  eq(nextStep([build], { running: [step("tc")], results }, limits), null, "need still running");
  eq(nextStep([build], { running: [], results: new Map([["tc", "passed"]]) }, limits), { start: build }, "need passed");
  eq(nextStep([c, build], { running: [a, b], results: new Map([["tc", "failed"]]) }, limits), { skip: build, because: "tc" }, "need failed: skip, even with no slot");
  eq(nextStep([build], { running: [], results: new Map([["tc", "skipped"]]) }, limits), { skip: build, because: "tc" }, "need skipped: skip");
}

// The report.
{
  eq(formatDuration(1234), "1.2s", "seconds");
  eq(formatDuration(125_000), "2m05s", "minutes");
  eq(formatDuration(59_940), "59.9s", "just under a minute");
  eq(formatDuration(59_960), "1m00s", "rounds up to a minute");
  eq(formatDuration(119_600), "2m00s", "rounds up to the next minute");

  const pass = (name: string, ms: number) => ({ step: step(name), status: "passed" as const, ms, code: 0, signal: null, output: "noise\n" });
  const quiet = report([pass("a", 500), pass("b", 4000), pass("c", 2000), pass("d", 100)], { label: "check", wallMs: 4100 });
  assert(quiet.ok, "all passed");
  eq(quiet.text, "check: 4 steps passed in 4.1s (slowest: b 4.0s, c 2.0s, a 0.5s)", "one line when everything passes");

  const failed = {
    step: step("tests/x-test.ts", { group: "test:x", cmd: ["bun", "tests/x-test.ts"] }),
    status: "failed" as const,
    ms: 1500,
    code: 1,
    signal: null,
    output: "first line\nError: boom\n    at x-test.ts:3\n",
  };
  const killed = { step: step("lint"), status: "failed" as const, ms: 100, code: null, signal: "SIGKILL", output: "" };
  const skipped = { step: step("build:next"), status: "skipped" as const, because: "typecheck:web" };
  const loud = report([pass("a", 500), failed, killed, skipped], { label: "check:build", wallMs: 2000 });
  assert(!loud.ok, "failures fail");
  const text = loud.text;
  assert(text.includes("✗ tests/x-test.ts (test:x): exit 1 after 1.5s"), "names the failing step and its group");
  assert(text.includes("rerun: bun tests/x-test.ts"), "says how to rerun it");
  assert(text.includes("first line\nError: boom\n    at x-test.ts:3"), "its complete output");
  assert(text.includes("✗ lint: killed by SIGKILL"), "a signal");
  assert(text.includes("(no output)"), "a step that printed nothing");
  assert(text.includes("- build:next: skipped, typecheck:web didn't pass"), "skips");
  assert(!text.includes("noise"), "a passing step's output stays out");
  assert(text.endsWith("check:build: 2 of 4 steps failed, 1 skipped in 2.0s: tests/x-test.ts, lint"), `summary last:\n${text}`);

  const heavy = { ...pass("tests/big-test.ts", 10), peakMB: 900 };
  const fine = { ...pass("tests/ok-test.ts", 10), peakMB: 180 };
  const notes = costNotes([heavy, fine]);
  eq(notes.length, 1, "only the step over its cost");
  assert(notes[0].includes("tests/big-test.ts peaked at 900 MB, over the 100 MB"), notes[0]);
  assert(report([heavy], { label: "check", wallMs: 10 }).text.startsWith("note: tests/big-test.ts"), "notes print on a pass");
}

console.log("check plan: ok");
