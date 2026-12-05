/**
 * Runs check steps as child processes, as many at once as `nextStep` in
 * ./plan.mjs allows, and collects each one's result and complete output.
 *
 * Each step runs in its own process group with its stdout and stderr going to
 * one file, so the output stays in the order it was written and a step's
 * ffmpeg, Blender or Bun workers go when it does. On SIGINT, SIGTERM or SIGHUP
 * no more steps start, every running group gets SIGTERM, then SIGKILL after
 * `graceMs`; the returned `interrupted` says which signal it was.
 */
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextStep, startOrder } from "./plan.mjs";

/**
 * @typedef {import("./plan.mjs").Step} Step
 * @typedef {import("./report.mjs").Result} Result
 * @typedef {{ step: Step, proc: import("bun").Subprocess, started: number }} Running
 */

const SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);

/** Signals a whole process group, ignoring one that's already gone. */
function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: every process in it has exited.
  }
}

/**
 * @param {Step[]} steps
 * @param {{
 *   cwd: string,
 *   slots: number,
 *   budgetMB: number,
 *   env?: Record<string, string | undefined>,
 *   graceMs?: number,
 *   onChange?: (state: { done: number, total: number, running: string[] }) => void,
 * }} options
 * @returns {Promise<{ results: Result[], interrupted: NodeJS.Signals | null }>}
 */
export function runSteps(steps, { cwd, slots, budgetMB, env = process.env, graceMs = 3000, onChange }) {
  const logDir = mkdtempSync(join(tmpdir(), "rescript-check-"));
  /** @type {Step[]} */
  let waiting = startOrder(steps);
  /** @type {Map<string, Running>} */
  const running = new Map();
  /** @type {Map<string, Result["status"]>} */
  const statuses = new Map();
  /** @type {Result[]} */
  const results = [];
  /** @type {NodeJS.Signals | null} */
  let interrupted = null;
  let killTimer;
  let spawned = 0;

  return new Promise((resolve) => {
    const record = (result) => {
      results.push(result);
      statuses.set(result.step.name, result.status);
    };

    const notify = () =>
      onChange?.({ done: results.length, total: steps.length, running: [...running.keys()] });

    const finish = () => {
      clearTimeout(killTimer);
      for (const signal of SIGNALS) process.off(signal, onSignal);
      process.off("exit", onExit);
      rmSync(logDir, { recursive: true, force: true });
      resolve({ results, interrupted });
    };

    const start = (step) => {
      const log = join(logDir, `${++spawned}-${step.name.replace(/[^\w.-]/g, "_")}.log`);
      let fd;
      /** @type {import("bun").Subprocess} */
      let proc;
      try {
        fd = openSync(log, "w");
        proc = Bun.spawn(step.cmd, {
          cwd,
          env: { ...env, ...step.env },
          stdin: "ignore",
          stdout: fd,
          stderr: fd,
          detached: true,
        });
      } catch (error) {
        // No log file (a full or over-quota temp directory) or no such
        // command: the step fails with the reason, and the run goes on.
        if (fd !== undefined) closeSync(fd);
        record({ step, status: "failed", ms: 0, code: null, signal: null, output: String(error) });
        return;
      }
      closeSync(fd); // The child has its own copy.
      const started = performance.now();
      running.set(step.name, { step, proc, started });
      proc.exited.then((code) => {
        running.delete(step.name);
        let output = "";
        try {
          output = readFileSync(log, "utf8");
        } catch {
          // The log went with an interrupted run's directory.
        }
        const maxRSS = proc.resourceUsage()?.maxRSS;
        record({
          step,
          status: code === 0 ? "passed" : "failed",
          ms: performance.now() - started,
          code: proc.signalCode ? null : code,
          signal: proc.signalCode ?? null,
          output,
          peakMB: maxRSS === undefined ? undefined : Math.round(Number(maxRSS) / 1e6),
        });
        pump();
      });
    };

    const pump = () => {
      if (interrupted) {
        if (running.size === 0) finish();
        return;
      }
      for (;;) {
        const next = nextStep(waiting, { running: [...running.values()].map((r) => r.step), results: statuses }, { slots, budgetMB });
        if (next === null) break;
        if ("skip" in next) {
          waiting = waiting.filter((s) => s !== next.skip);
          record({ step: next.skip, status: "skipped", because: next.because });
          continue;
        }
        waiting = waiting.filter((s) => s !== next.start);
        start(next.start);
      }
      if (running.size === 0) {
        // Nothing can start: whatever's left needs a step that isn't in the run.
        for (const step of waiting) {
          const missing = step.needs.find((n) => !statuses.has(n)) ?? "?";
          record({ step, status: "skipped", because: missing });
        }
        waiting = [];
        finish();
        return;
      }
      notify();
    };

    function onSignal(signal) {
      if (interrupted) return;
      interrupted = signal;
      waiting = [];
      for (const { proc } of running.values()) killGroup(proc.pid, "SIGTERM");
      killTimer = setTimeout(() => {
        for (const { proc } of running.values()) killGroup(proc.pid, "SIGKILL");
      }, graceMs);
      pump();
    }

    /** Last resort if the runner exits with steps still running. */
    function onExit() {
      for (const { proc } of running.values()) killGroup(proc.pid, "SIGKILL");
    }

    for (const signal of SIGNALS) process.on(signal, onSignal);
    process.on("exit", onExit);
    pump();
  });
}
