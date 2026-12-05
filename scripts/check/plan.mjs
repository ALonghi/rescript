/**
 * What `bun run check` and `bun run check:build` run, and in what order: the
 * steps, what each one waits for, what each one costs, and the scheduling
 * rule that keeps a dozen of them inside the machine's cores and memory.
 *
 * Pure: no processes, no file system. scripts/check.mjs feeds it
 * package.json's scripts and the machine's limits, and scripts/check/pool.mjs
 * asks `nextStep` what to do whenever a slot frees up.
 */

/**
 * @typedef {object} Step
 * @property {string} name     what the summary and failures call it, and what a filter matches
 * @property {string} [group]  the package.json `test:*` script listing a test file; a filter matches it too
 * @property {string[]} cmd    argv, run from the repo root
 * @property {string[]} needs  steps that must pass first; if one doesn't, this one is skipped
 * @property {Record<string, string>} [env]  extra environment for this step only
 * @property {number} mb       peak memory it may use, counted against the memory budget
 * @property {number} seconds  how long it takes on an idle machine; longer steps start first
 */

/**
 * Measured cost of the steps that are slow or big, so the longest start
 * first and the big ones don't all run at once. Peak RSS is the whole
 * process tree's (test plus the ffmpeg, Blender or Bun workers it starts),
 * sampled every 40 ms while each ran alone on a 12-core Linux machine (the
 * web build from a cold .next cache), plus about 25% headroom. Anything not listed costs `DEFAULT_COST`; the summary
 * names a step whose own peak goes past what it's given here, so a new heavy
 * test gets noticed and added.
 */
export const STEP_COSTS = {
  lint: { seconds: 14, mb: 1350 },
  "typecheck:web": { seconds: 2.5, mb: 350 },
  "typecheck:electron": { seconds: 0.5, mb: 200 },
  "build:next": { seconds: 25, mb: 2600 },
  "build:electron": { seconds: 2, mb: 400 },
  "tests/sequence-export-test.ts": { seconds: 315, mb: 750 },
  "tests/blend-render-test.ts": { seconds: 190, mb: 450 },
  "tests/export-progress-test.ts": { seconds: 130, mb: 500 },
  "tests/caption-frames-test.ts": { seconds: 41, mb: 750 },
  "tests/audio-export-test.ts": { seconds: 41, mb: 450 },
  "tests/vfr-export-test.ts": { seconds: 34, mb: 550 },
  "tests/audio-export-wasm-test.ts": { seconds: 25, mb: 800 },
  "tests/pause-export-test.ts": { seconds: 21, mb: 550 },
  "tests/aaf-test.ts": { seconds: 20, mb: 650 },
  "tests/interchange-test.ts": { seconds: 20, mb: 600 },
  "tests/coarse-timebase-export-test.ts": { seconds: 6, mb: 400 },
  "tests/native-ffmpeg-test.ts": { seconds: 15, mb: 600 },
  "tests/cleanup-export-test.ts": { seconds: 14, mb: 750 },
  "tests/webm-export-test.ts": { seconds: 10, mb: 400 },
  "tests/caption-ass-test.ts": { seconds: 7, mb: 400 },
  "tests/preview-render-test.ts": { seconds: 5, mb: 650 },
  "tests/blend-test.ts": { seconds: 5, mb: 550 },
  "tests/cleanup-graph-test.ts": { seconds: 3.5, mb: 550 },
  "tests/caption-look-test.ts": { seconds: 3, mb: 350 },
  "tests/project-bundle-test.ts": { seconds: 2.5, mb: 200 },
  "tests/project-save-test.ts": { seconds: 2, mb: 200 },
  "tests/channel-scan-test.ts": { seconds: 1.5, mb: 350 },
  "tests/caption-fonts-test.ts": { seconds: 1, mb: 500 },
};

/** Every other step: the light tests peak at 30–210 MB and finish in a second. */
export const DEFAULT_COST = { seconds: 0.5, mb: 250 };

/** The most memory the steps may hold at once by default: the hook often runs
 *  under `systemd-run -p MemoryMax=8G`, and this leaves room for the runner,
 *  page cache and whatever else is in that cgroup. */
export const MAX_BUDGET_MB = 6144;

/** One command of a `test:*` script, which runs one test file:
 *  `bun tests/vad-test.ts`. The commands are joined with `&&`. */
export const TEST_COMMAND = /^bun (tests\/[\w.-]+-test\.ts)$/;

/**
 * The test files package.json's `test:*` scripts run, in script order, each
 * with the script that lists it. The scripts are the registry and the
 * grouping; tests/test-registry-test.ts keeps them complete.
 *
 * @param {Record<string, string>} scripts
 * @returns {{ file: string, group: string }[]}
 */
export function testFiles(scripts) {
  const out = [];
  for (const [group, command] of Object.entries(scripts)) {
    if (!group.startsWith("test:")) continue;
    for (const part of command.split("&&")) {
      const file = TEST_COMMAND.exec(part.trim())?.[1];
      if (file) out.push({ file, group });
    }
  }
  return out;
}

/** @param {string} name @param {Omit<Step, "mb" | "seconds">} step @returns {Step} */
function costed(name, step) {
  return { ...DEFAULT_COST, ...STEP_COSTS[name], ...step, name };
}

/** @param {string} script */
const runScript = (script) => ["bun", "run", "--silent", script];

/**
 * `bun run check`, the pre-commit gate: file length, lint, both typechecks
 * and every test file, all independent of each other.
 *
 * @param {Record<string, string>} scripts package.json's scripts
 * @returns {Step[]}
 */
export function checkSteps(scripts) {
  const seen = new Set();
  const tests = [];
  for (const { file, group } of testFiles(scripts)) {
    if (seen.has(file)) continue; // Listed twice: run it once.
    seen.add(file);
    tests.push(costed(file, { group, cmd: ["bun", file], needs: [] }));
  }
  return [
    costed("file-length", { cmd: runScript("check:file-length"), needs: [] }),
    costed("lint", { cmd: runScript("lint"), needs: [] }),
    costed("typecheck:web", { cmd: runScript("typecheck:web"), needs: [] }),
    costed("typecheck:electron", { cmd: runScript("typecheck:electron"), needs: [] }),
    ...tests,
  ];
}

/**
 * `bun run check:build`, the pre-push gate: both typechecks and both builds.
 * The web build waits for the web typecheck: it skips Next's own type pass
 * because that one ran (see next.config.ts), and it rewrites the
 * .next/types that `next typegen` writes. The Electron typecheck and bundle
 * (which only writes electron-dist/) run alongside.
 *
 * @returns {Step[]}
 */
export function buildSteps() {
  return [
    costed("typecheck:web", { cmd: runScript("typecheck:web"), needs: [] }),
    costed("typecheck:electron", { cmd: runScript("typecheck:electron"), needs: [] }),
    costed("build:next", {
      cmd: runScript("build"),
      needs: ["typecheck:web"],
      env: { RESCRIPT_TYPECHECKED: "1" },
    }),
    costed("build:electron", { cmd: runScript("build:electron"), needs: [] }),
  ];
}

/**
 * The steps a command line asks for: those whose name or group contains one
 * of the filters (all of them with no filters), plus whatever they need.
 * Returns the filters that matched nothing, so a typo fails instead of
 * quietly running nothing.
 *
 * @param {Step[]} steps
 * @param {string[]} filters
 * @returns {{ steps: Step[], unmatched: string[] }}
 */
export function selectSteps(steps, filters) {
  if (filters.length === 0) return { steps, unmatched: [] };
  const matches = (step, filter) => step.name.includes(filter) || (step.group ?? "").includes(filter);
  const unmatched = filters.filter((f) => !steps.some((s) => matches(s, f)));
  const wanted = new Set(steps.filter((s) => filters.some((f) => matches(s, f))).map((s) => s.name));
  const byName = new Map(steps.map((s) => [s.name, s]));
  const queue = [...wanted];
  while (queue.length > 0) {
    for (const need of byName.get(queue.pop())?.needs ?? []) {
      if (!wanted.has(need)) {
        wanted.add(need);
        queue.push(need);
      }
    }
  }
  return { steps: steps.filter((s) => wanted.has(s.name)), unmatched };
}

/**
 * The order to try steps in: file length first (it's instant and the most
 * common failure), then longest first, so the slow ones aren't left to run
 * alone at the end while every other core idles.
 *
 * @param {Step[]} steps
 * @returns {Step[]}
 */
export function startOrder(steps) {
  const rank = (s) => (s.name === "file-length" ? Infinity : s.seconds);
  return [...steps].sort((a, b) => rank(b) - rank(a));
}

/**
 * How many steps run at once: one per core the process may use.
 *
 * @param {number} parallelism os.availableParallelism()
 * @param {number | undefined} [jobs] an explicit --jobs
 */
export function slotCount(parallelism, jobs) {
  const n = jobs ?? parallelism;
  return Math.max(1, Math.floor(n));
}

/**
 * The memory the running steps may add up to: `MAX_BUDGET_MB`, or three
 * quarters of the tightest limit (RAM, or the memory.max of a cgroup the
 * runner is in) if that's smaller. A step bigger than the budget still runs,
 * alone (see `nextStep`).
 *
 * @param {{ totalMB: number, cgroupMB?: number[] }} limits
 */
export function memoryBudget({ totalMB, cgroupMB = [] }) {
  const tightest = Math.min(totalMB, ...cgroupMB);
  return Math.min(MAX_BUDGET_MB, Math.floor(tightest * 0.75));
}

/**
 * What to do next with the waiting steps (in `startOrder`):
 * - `skip` the first whose needs didn't all pass;
 * - else `start` the first whose needs passed and that fits in a free slot
 *   and the memory left (a smaller one may go ahead of a big one that has
 *   to wait for memory);
 * - else nothing until something finishes (`null`).
 *
 * @param {Step[]} waiting
 * @param {{ running: Step[], results: Map<string, "passed" | "failed" | "skipped"> }} state
 * @param {{ slots: number, budgetMB: number }} limits
 * @returns {{ start: Step } | { skip: Step, because: string } | null}
 */
export function nextStep(waiting, { running, results }, { slots, budgetMB }) {
  for (const step of waiting) {
    const blocked = step.needs.find((n) => results.has(n) && results.get(n) !== "passed");
    if (blocked) return { skip: step, because: blocked };
  }
  if (running.length >= slots) return null;
  const used = running.reduce((sum, s) => sum + s.mb, 0);
  for (const step of waiting) {
    if (!step.needs.every((n) => results.get(n) === "passed")) continue;
    if (running.length > 0 && used + step.mb > budgetMB) continue;
    return { start: step };
  }
  return null;
}
