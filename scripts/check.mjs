#!/usr/bin/env bun
/**
 * The pre-commit and pre-push gates, run in parallel.
 *
 *   bun run check          file length, lint, both typechecks and every test
 *                          file (pre-commit hook)
 *   bun run check:build    both typechecks, then the web build, with the
 *                          Electron bundle alongside (pre-push hook)
 *
 *   bun scripts/check.mjs [--build] [--jobs N] [--list] [filter...]
 *
 * A filter runs only the steps whose name or test group contains it, plus
 * whatever those need: `bun run check audio`, `bun run check test:captions`,
 * `bun run check lint typecheck`. `--list` prints the steps instead.
 *
 * Every step runs, however many fail, except the web build, which a failed
 * web typecheck skips (it would skip its own type pass). Quiet when all pass (one line with the
 * wall time and the slowest steps); otherwise each failure's complete output
 * and a nonzero exit. The steps, their costs and the scheduling rule are in
 * scripts/check/plan.mjs; the process handling is in scripts/check/pool.mjs.
 */
import { readFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSteps, checkSteps, memoryBudget, selectSteps, slotCount, startOrder } from "./check/plan.mjs";
import { runSteps } from "./check/pool.mjs";
import { formatDuration, report } from "./check/report.mjs";

// Bun before 1.4 reads `bun check` as `bun run check`: this script again,
// starting a dozen copies of itself. Fails first on such a Bun.
await import("./require-bun-check.mjs");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const MB = 1024 * 1024;

const USAGE = "usage: bun scripts/check.mjs [--build] [--jobs N] [--list] [filter...]";

/** @param {string[]} argv */
function parseArgs(argv) {
  const opts = { build: false, list: false, jobs: undefined, filters: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--build") opts.build = true;
    else if (arg === "--list") opts.list = true;
    else if (arg === "--jobs" || arg === "-j") {
      opts.jobs = Number(argv[++i]);
      if (!Number.isInteger(opts.jobs) || opts.jobs < 1) throw new Error(`--jobs takes a positive whole number\n${USAGE}`);
    } else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n${USAGE}`);
    else opts.filters.push(arg);
  }
  return opts;
}

/** memory.max of every cgroup the runner is in, innermost first, in MB. */
function cgroupLimitsMB() {
  const limits = [];
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"));
    let path = line?.slice(3).trim();
    while (path) {
      try {
        const max = readFileSync(join("/sys/fs/cgroup", path, "memory.max"), "utf8").trim();
        if (max !== "max") limits.push(Math.floor(Number(max) / MB));
      } catch {
        // No memory controller at this level.
      }
      if (path === "/") break;
      path = dirname(path);
    }
  } catch {
    // Not Linux, or no cgroup v2.
  }
  return limits;
}

const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const label = opts.build ? "check:build" : "check";
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  const all = opts.build ? buildSteps() : checkSteps(scripts);
  const { steps, unmatched } = selectSteps(all, opts.filters);
  if (unmatched.length > 0) {
    console.error(`${label}: no step matches ${unmatched.map((f) => `"${f}"`).join(", ")} (see --list)`);
    return 2;
  }
  const slots = slotCount(availableParallelism(), opts.jobs);
  const budgetMB = memoryBudget({ totalMB: Math.floor(totalmem() / MB), cgroupMB: cgroupLimitsMB() });
  if (opts.list) {
    console.log(`${steps.length} steps, ${slots} at a time, within ${budgetMB} MB; in start order:`);
    for (const s of startOrder(steps)) console.log(`  ${s.name}${s.group ? `  (${s.group})` : ""}  ${s.mb} MB`);
    return 0;
  }
  const t0 = performance.now();
  const tty = process.stderr.isTTY;
  const status = (text) => tty && process.stderr.write(`\r\x1b[2K${text}`);
  const { results, interrupted } = await runSteps(steps, {
    cwd: root,
    slots,
    budgetMB,
    onChange: ({ done, total, running }) =>
      status(`${label}: ${done}/${total} done, ${formatDuration(performance.now() - t0)}; running ${running.join(", ")}`.slice(0, process.stderr.columns ?? 120)),
  });
  status("");

  if (interrupted) {
    console.error(`${label}: stopped by ${interrupted} after ${formatDuration(performance.now() - t0)}`);
    return 128 + SIGNAL_NUMBERS[interrupted];
  }
  const { text, ok } = report(results, { label, wallMs: performance.now() - t0 });
  (ok ? console.log : console.error)(text);
  return ok ? 0 : 1;
}

process.exitCode = await main();
