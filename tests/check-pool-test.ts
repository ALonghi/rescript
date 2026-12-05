/**
 * The parallel check's process pool (scripts/check/pool.mjs): every step
 * runs however many fail, output is captured whole and in order, the slot
 * and memory limits hold, a failed need skips what waits on it, and a signal
 * stops every step's whole process group.
 * Run: bun tests/check-pool-test.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runSteps } from "../scripts/check/pool.mjs";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const dir = mkdtempSync(join(tmpdir(), "rescript-check-pool-"));
const root = process.cwd();
type Step = Parameters<typeof runSteps>[0][number];
const sh = (name: string, script: string, more: Partial<Step> = {}): Step => ({
  name,
  cmd: ["sh", "-c", script],
  needs: [],
  mb: 100,
  seconds: 1,
  ...more,
});
const byName = (results: Awaited<ReturnType<typeof runSteps>>["results"]) =>
  new Map(results.map((r) => [r.step.name, r]));

try {
  // Every step runs and reports; output is both streams in the order written.
  {
    const { results, interrupted } = await runSteps(
      [
        sh("ok", "echo fine"),
        sh("fails", "echo one; echo two >&2; echo three; exit 3"),
        sh("signal", "kill -TERM $$"),
        sh("after", "echo still ran", { seconds: 0 }),
        sh("env", 'test "$CHECK_POOL_VAR" = yes', { env: { CHECK_POOL_VAR: "yes" } }),
        { ...sh("missing", ""), cmd: ["rescript-no-such-command"] },
      ],
      { cwd: root, slots: 2, budgetMB: 1000 }
    );
    assert(interrupted === null, "not interrupted");
    const r = byName(results);
    assert(results.length === 6, "every step reported");
    assert(r.get("ok")?.status === "passed", "passing step");
    assert(r.get("fails")?.status === "failed" && r.get("fails")?.code === 3, "exit code");
    assert(r.get("fails")?.output === "one\ntwo\nthree\n", `interleaved output: ${JSON.stringify(r.get("fails")?.output)}`);
    assert(r.get("signal")?.status === "failed" && r.get("signal")?.signal === "SIGTERM", "killed by a signal");
    assert(r.get("after")?.status === "passed", "runs after failures");
    assert(r.get("env")?.status === "passed", "per-step env");
    const missing = r.get("missing");
    assert(missing?.status === "failed" && /rescript-no-such-command|ENOENT/.test(missing.output ?? ""), `a command that can't start: ${JSON.stringify(missing)}`);
    assert(typeof r.get("ok")?.peakMB === "number", "peak memory measured");
  }

  // Slots and memory: never more running than allowed.
  {
    const log = join(dir, "concurrency.log");
    const tracked = (name: string, mb: number) =>
      // A second each, so the steps allowed together overlap even on a busy machine.
      sh(name, `echo "+ ${name}" >> ${log}; sleep 1; echo "- ${name}" >> ${log}`, { mb });
    const maxConcurrent = () => {
      let now = 0;
      let max = 0;
      for (const line of readFileSync(log, "utf8").trim().split("\n")) {
        now += line.startsWith("+") ? 1 : -1;
        max = Math.max(max, now);
      }
      rmSync(log);
      return max;
    };
    await runSteps([1, 2, 3, 4, 5].map((i) => tracked(`s${i}`, 10)), { cwd: root, slots: 2, budgetMB: 1000 });
    const bySlots = maxConcurrent();
    assert(bySlots === 2, `slots cap: ${bySlots}`);
    await runSteps([1, 2, 3, 4].map((i) => tracked(`m${i}`, 400)), { cwd: root, slots: 8, budgetMB: 1000 });
    const byMemory = maxConcurrent();
    assert(byMemory === 2, `memory cap: ${byMemory}`);
  }

  // A failed need skips what waits on it; a need nobody runs skips too.
  {
    const { results } = await runSteps(
      [
        sh("tc", "exit 1"),
        sh("build", "echo never", { needs: ["tc"] }),
        sh("other", "true"),
        sh("orphan", "true", { needs: ["missing"] }),
      ],
      { cwd: root, slots: 4, budgetMB: 1000 }
    );
    const r = byName(results);
    assert(r.get("build")?.status === "skipped" && r.get("build")?.because === "tc", "skipped after a failed need");
    assert(r.get("other")?.status === "passed", "independent step still runs");
    assert(r.get("orphan")?.status === "skipped" && r.get("orphan")?.because === "missing", "need not in the run");
  }

  // A signal stops everything, grandchildren included, and starts nothing new.
  {
    const pids = join(dir, "pids");
    const started = join(dir, "started");
    const long = (name: string) =>
      sh(name, `sleep 60 & echo $! >> ${pids}; echo $$ >> ${pids}; echo ${name} >> ${started}; wait`, { seconds: 10 });
    const run = runSteps([long("a"), long("b"), sh("later", `echo later >> ${started}`, { seconds: 0 })], {
      cwd: root,
      slots: 2,
      budgetMB: 1000,
      graceMs: 500,
    });
    const until = Date.now() + 5000;
    while ((!existsSync(started) || readFileSync(started, "utf8").trim().split("\n").length < 2) && Date.now() < until) {
      await sleep(20);
    }
    process.kill(process.pid, "SIGINT");
    const { interrupted, results } = await run;
    assert(interrupted === "SIGINT", "reports the signal");
    assert(!readFileSync(started, "utf8").includes("later"), "nothing starts after the signal");
    assert(results.every((r) => r.status === "failed"), "the running steps end as failed");
    const alive = (pid: number) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
      } catch {
        return false;
      }
    };
    const all = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    assert(all.length === 4, `four processes recorded: ${all}`);
    const gone = Date.now() + 3000;
    while (all.some(alive) && Date.now() < gone) await sleep(20);
    assert(!all.some(alive), `processes left running: ${all.filter(alive)}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("check pool: ok");
