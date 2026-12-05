/**
 * The desktop app's temp folders (electron/tempSessions.ts): a launch sweeps
 * what crashed runs left, never the folder of another app still running
 * (a second install, a dev build or `--user-data-dir` runs beside this one,
 * past the single-instance lock), nor its own.
 * Run: bun tests/temp-sessions-test.ts
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fallbackRootNames, folderTrust, LEGACY_ROOT_NAME, processAlive, sessionPid, staleSessions, tempRootName, tempSessions } from "../electron/tempSessions";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const same = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// Names.
assert(sessionPid("1733300000000-4242") === 4242, "a session folder's pid");
for (const name of ["4242", "abc-12", "1-0", "1-2-3", ".DS_Store", "1733300000000-"]) {
  assert(sessionPid(name) === null, `not a session folder: ${name}`);
}

// One root per user (a shared /tmp on Linux); Windows has no uid. Never the legacy name, which earlier versions sweep whole.
assert(tempRootName(1000) === "rescript-sessions-1000" && tempRootName(1001) !== tempRootName(1000), "a root per user");
assert(tempRootName(null) === "rescript-sessions", "no uid: the plain root");
assert(![tempRootName(null), tempRootName(1000)].includes(LEGACY_ROOT_NAME), "not the root earlier versions sweep");

// Whose a folder is.
const stat = (o: { uid?: number; mode?: number; dir?: boolean; link?: boolean }) => ({
  uid: o.uid ?? 1000,
  mode: o.mode ?? 0o40700,
  isDirectory: () => o.dir ?? true,
  isSymbolicLink: () => o.link ?? false,
});
assert(folderTrust(stat({}), 1000) === "own", "this user's private folder");
assert(folderTrust(stat({ mode: 0o40755 }), 1000) === "loose", "this user's, open to others: tightened");
assert(folderTrust(stat({ mode: 0o40777 }), 1000) === "loose", "this user's, writable by all: tightened");
assert(folderTrust(stat({ uid: 1001 }), 1000) === "foreign", "another user's");
assert(folderTrust(stat({ link: true, dir: false }), 1000) === "foreign", "a link");
assert(folderTrust(stat({ dir: false }), 1000) === "foreign", "a file");
assert(folderTrust(stat({ uid: 0, mode: 0o40777 }), null) === "own", "no uid (Windows): any real folder");
assert(folderTrust(stat({ link: true, dir: false }), null) === "foreign", "no uid: still not a link");

// The private roots runs make beside a root that isn't theirs (mkdtemp: name, "-", six letters or digits).
assert(
  same(fallbackRootNames(["r-1000-aB3dE9", "r-1000", "r-1000-abc", "r-1000-aB3dE9x", "r-1000-aB3d_9", "r-10000-aB3dE9", "x-1000-aB3dE9"], "r-1000"), ["r-1000-aB3dE9"]),
  "only the root's own mkdtemp siblings"
);

// What a launch sweeps.
const alive = (pids: number[]) => (pid: number) => pids.includes(pid);
const entries = ["100-7", "200-8", "300-9", "400-5", "stray", "500-5"];
assert(
  same(staleSessions(entries, "500-5", 5, alive([7, 5])), ["200-8", "300-9", "400-5", "stray"]),
  "removes dead apps' folders, a stray entry and an earlier run with its own pid; keeps a running app's and its own"
);
assert(same(staleSessions(entries, null, 5, alive([7, 8, 9])), ["400-5", "500-5", "stray"]), "before it makes a folder, only its own pid's earlier runs and strays");
assert(staleSessions([], null, 5, alive([])).length === 0, "an empty root");

// Whether a pid runs: this process does, a child that has exited doesn't.
assert(processAlive(process.pid), "this process is running");
const child = spawnSync(process.execPath, ["-e", "0"]);
assert(child.pid > 0 && !processAlive(child.pid), "an exited child isn't running");

// On disk: two apps on one root.
const root = mkdtempSync(join(tmpdir(), "rescript-temp-sessions-"));
try {
  const exited = spawnSync(process.execPath, ["-e", "0"]).pid;
  const other = join(root, `1-${process.ppid}`); // another app, still running (this test's parent)
  const crashed = join(root, `2-${exited}`);
  for (const dir of [other, crashed]) {
    mkdirSync(dir);
    writeFileSync(join(dir, "render.mp4"), "x");
  }
  const app = tempSessions(() => root);
  const file = app.path("a.wav");
  assert(dirname(dirname(file)) === root && basename(file) === "a.wav", "a path in its own folder under the root");
  assert(existsSync(dirname(file)), "its folder is made on first use");
  app.sweep();
  assert(same(readdirSync(root), [basename(other), basename(dirname(file))]), `sweep keeps the running app's folder and its own: ${readdirSync(root).join(", ")}`);
  assert(existsSync(join(other, "render.mp4")), "the running app's render survives");
  app.remove();
  assert(same(readdirSync(root), [basename(other)]), "quit removes its own folder only");
  app.remove();
  tempSessions(() => join(root, "missing")).sweep();
  // An earlier version's root: its crashed runs' folders go, a running app's stays, and its own pid's (another run) goes too.
  const legacy = join(root, "legacy");
  const newRoot = join(root, "new");
  for (const dir of [`1-${process.ppid}`, `2-${exited}`, `3-${process.pid}`]) mkdirSync(join(legacy, dir), { recursive: true });
  const upgraded = tempSessions(() => newRoot, () => [legacy, newRoot]);
  const mine = basename(dirname(upgraded.path("x")));
  mkdirSync(join(newRoot, `4-${exited}`));
  upgraded.sweep();
  assert(same(readdirSync(legacy), [`1-${process.ppid}`]), `the old root: only a running app's folder stays: ${readdirSync(legacy).join(", ")}`);
  assert(same(readdirSync(newRoot), [mine]), "its own root swept once, its own folder kept");
  upgraded.remove();
  rmSync(legacy, { recursive: true });
  // Private: a root this user made open to others (an earlier version, a umask) is tightened, and its folder is 0700.
  if (process.getuid) {
    const loose = join(root, "loose");
    mkdirSync(loose, { mode: 0o755 });
    chmodSync(loose, 0o755);
    const run = tempSessions(() => loose);
    const folder = dirname(run.path("x"));
    assert((statSync(loose).mode & 0o777) === 0o700, `the root tightened to 0700: ${(statSync(loose).mode & 0o777).toString(8)}`);
    assert((statSync(folder).mode & 0o777) === 0o700, `its folder made 0700: ${(statSync(folder).mode & 0o777).toString(8)}`);
    run.remove();
    // A root that's a link (someone else's doing, on a shared /tmp): never written in nor swept; a private folder of the run's own instead.
    const target = join(root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "precious"), "x");
    mkdirSync(join(target, `9-${exited}`));
    const link = join(root, "link");
    symlinkSync(target, link);
    const linked = tempSessions(() => link, () => [link]);
    const away = linked.path("y");
    assert(!away.startsWith(target) && !away.startsWith(`${link}/`), `not in the linked root: ${away}`);
    const fallback = dirname(dirname(away));
    assert(basename(fallback).startsWith("link-") && (statSync(fallback).mode & 0o777) === 0o700, `a private root of its own: ${fallback}`);
    linked.sweep();
    assert(same(readdirSync(target), ["precious", `9-${exited}`]), "the link's target is never swept");
    linked.remove();
    assert(!existsSync(fallback) && lstatSync(link).isSymbolicLink(), "quit removes its own root, not the link");
    // A crashed run's private root: a later launch takes its stale folder, and the root itself once it's empty and old enough
    // that no run is about to use it. A running app's private root, or a fresh one, stays.
    const crashedRun = tempSessions(() => link, () => [], exited);
    const crashedFolder = dirname(crashedRun.path("render.mp4"));
    writeFileSync(join(crashedFolder, "render.mp4"), "x");
    const crashedRoot = dirname(crashedFolder);
    const runningRun = tempSessions(() => link, () => [], process.ppid);
    const runningFolder = dirname(runningRun.path("render.mp4"));
    const freshRoot = mkdtempSync(`${link}-`);
    const old = new Date(Date.now() - 3_600_000);
    for (const dir of [crashedRoot, dirname(runningFolder)]) utimesSync(dir, old, old);
    const later = tempSessions(() => link);
    later.sweep();
    assert(!existsSync(crashedRoot), "a crashed run's private root, swept and gone");
    assert(existsSync(runningFolder), "a running app's private root and folder stay");
    assert(existsSync(freshRoot), "a private root made just now stays, empty or not");
    const laterFolder = dirname(later.path("z"));
    later.sweep();
    assert(existsSync(laterFolder), "a run's own private root and folder survive its own sweep");
    later.remove();
    rmSync(dirname(runningFolder), { recursive: true });
    rmSync(freshRoot, { recursive: true });
  }
  // A folder that can't be removed doesn't stop the sweep, nor throw.
  if (process.getuid?.() !== 0) {
    // Locked and removable folders interleaved, so some removable one comes after a locked one whatever order the directory lists them in.
    const locked = [3, 5, 7].map((n) => join(root, `${n}-${exited}`));
    const removable = [4, 6, 8].map((n) => join(root, `${n}-${exited}`));
    for (const dir of locked) {
      mkdirSync(join(dir, "inner"), { recursive: true });
      writeFileSync(join(dir, "inner", "f"), "x");
      chmodSync(dir, 0o500);
    }
    for (const dir of removable) mkdirSync(dir);
    try {
      tempSessions(() => root).sweep();
      assert(locked.every((d) => existsSync(d)) && removable.every((d) => !existsSync(d)), "the sweep goes past folders it can't remove");
    } finally {
      for (const dir of locked) chmodSync(dir, 0o700);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("temp sessions: ok");
