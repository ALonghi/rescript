/**
 * The desktop app's private temp root (electron/tempSessions.ts) when
 * things go wrong under it: a session folder that can't be made right after
 * the root (a full /tmp), and a root that goes (another launch's sweep, a
 * temp cleaner) and comes back as a link to someone else's folder. Its files
 * are never written there, nor removed through it.
 * Run: bun tests/temp-sessions-faults-test.ts
 */
import { mock } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const real = { ...fs };
/** Fail the next mkdir of a session folder (`<ms>-<pid>`) with ENOSPC, as on a full /tmp. */
let failSession = false;
mock.module("node:fs", () => ({
  ...real,
  mkdirSync: (path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (failSession && /^\d+-\d+$/.test(basename(String(path)))) {
      failSession = false;
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    return real.mkdirSync(path, options);
  },
}));
const { tempSessions } = await import("../electron/tempSessions");

if (process.getuid) {
  const base = real.mkdtempSync(join(tmpdir(), "rescript-temp-faults-"));
  try {
    // The shared root isn't this user's (here: a link), so runs use private roots beside it.
    real.mkdirSync(join(base, "elsewhere"));
    const root = join(base, "root");
    real.symlinkSync(join(base, "elsewhere"), root);
    const privateRoots = () => real.readdirSync(base).filter((n) => n.startsWith("root-"));

    // A private root whose folder can't be made isn't kept: left empty, a later launch's sweep would take it from under the run.
    const run = tempSessions(() => root);
    failSession = true;
    let threw = false;
    try {
      run.path("a.wav");
    } catch {
      threw = true;
    }
    assert(threw, "no folder, no path");
    assert(privateRoots().length === 0, `the empty private root is gone with it: ${privateRoots().join(", ")}`);
    const file = run.path("b.wav");
    const first = dirname(dirname(file));
    assert(privateRoots().length === 1 && basename(first) === privateRoots()[0], "the next try makes a fresh one");

    // The private root goes (swept, cleaned) and its name comes back as a link to another user's folder: the run
    // makes a fresh root instead of writing through it, and quitting doesn't remove through it.
    const theirs = join(base, "theirs");
    real.mkdirSync(theirs, { mode: 0o777 });
    real.rmSync(first, { recursive: true });
    real.symlinkSync(theirs, first);
    const next = run.path("c.wav");
    assert(!next.startsWith(`${first}/`) && dirname(dirname(next)) !== first, `not through the link: ${next}`);
    assert(real.readdirSync(theirs).length === 0, "nothing written in their folder");
    const decoy = join(theirs, basename(dirname(file)));
    real.mkdirSync(decoy);
    run.remove();
    assert(real.existsSync(decoy), "quitting removes nothing through the link");
    assert(!real.existsSync(dirname(next)) && !real.existsSync(dirname(dirname(next))), "its own fresh root and folder, removed");
  } finally {
    real.rmSync(base, { recursive: true, force: true });
  }
}

console.log("temp sessions, faults: ok");
