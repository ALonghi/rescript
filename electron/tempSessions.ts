/**
 * The desktop app's temp files: one folder per running app under a root
 * per user (`$TMPDIR/rescript-sessions-<uid>`, `tempRootName`), named
 * `<start ms>-<pid>`, removed on quit.
 *
 * A crash or force-quit skips the quit, so each launch sweeps the folders
 * left behind. Folders of an app still running are not left behind: the
 * single-instance lock (electron/main.ts) is per user-data folder, so a dev
 * build, a second install or `--user-data-dir` runs beside this one on the
 * same root, and its folder can hold a render waiting for Save….
 *
 * The root and each folder are this user's alone (0700): on Linux the temp
 * folder is a shared /tmp, where the root's name is known to everyone. A
 * root that isn't (another user's, or a link) is never written in nor swept;
 * the app's files go in a private folder of its own instead.
 *
 * No runtime import of "electron" here, so tests/temp-sessions-test.ts runs
 * it under plain Bun.
 */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

/** The pid in a session folder's name; null for a name the app doesn't make. */
export function sessionPid(name: string): number | null {
  const match = /^\d+-(\d+)$/.exec(name);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Which of the root's entries to remove, for the app with `ownPid` whose
 * folder is `own` (null before it makes one): every one but its own and
 * those of a process still running. Another folder with its own pid is from
 * an earlier run that had the same pid, and is gone with it. A folder whose
 * pid a new process has taken stays until a launch after that one ends.
 */
export function staleSessions(names: readonly string[], own: string | null, ownPid: number, alive: (pid: number) => boolean): string[] {
  return names.filter((name) => {
    if (name === own) return false;
    const pid = sessionPid(name);
    if (pid === null || pid === ownPid) return true;
    return !alive(pid);
  });
}

/** Whether a process with this pid is running: signal 0 checks without sending; EPERM is one we may not signal, still running. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove a folder; one that can't be (in use, no permission) is left for a later launch, not an error. */
function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Left for the next sweep.
  }
}

/** The root's name before 2026-12 (every user's, on Linux): earlier versions' leftovers, and a running earlier version's folder, are in it. */
export const LEGACY_ROOT_NAME = "rescript-media";

/**
 * The root the app's folders go in, under the system's temp folder: one per
 * user (Windows has no uid, null, and a temp folder per user). Not the
 * legacy name, whose sweep in earlier versions spares no folder but its own.
 */
export function tempRootName(uid: number | null = currentUid()): string {
  return uid === null ? "rescript-sessions" : `rescript-sessions-${uid}`;
}

function currentUid(): number | null {
  return process.getuid?.() ?? null;
}

/**
 * Whether a folder is this user's own: "own" a real folder (not a link)
 * owned by `uid` that nobody else can enter, "loose" the same but open to
 * others (to tighten), "foreign" one to keep out of. With no uid (Windows),
 * any real folder.
 */
export function folderTrust(st: Pick<Stats, "uid" | "mode" | "isDirectory" | "isSymbolicLink">, uid: number | null): "own" | "loose" | "foreign" {
  if (st.isSymbolicLink() || !st.isDirectory()) return "foreign";
  if (uid === null) return "own";
  if (st.uid !== uid) return "foreign";
  return (st.mode & 0o077) === 0 ? "own" : "loose";
}

/** Whether `path` is a folder of this user's now (not gone, not a link, not someone else's). */
function isOwn(path: string, uid: number | null): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the app's own temp root or a folder it named, never a renderer path
    return folderTrust(lstatSync(path), uid) !== "foreign";
  } catch {
    return false;
  }
}

/**
 * Make `path` a private folder of this user's (made 0700, or tightened to
 * it); false where it's someone else's or a link. `recursive` makes its
 * parents too: only for the shared root, whose parent is the system's temp
 * folder. A folder inside a root is made alone, so a root that has gone is
 * never made again under the same name (by then it may be someone else's).
 */
function claim(path: string, uid: number | null, recursive: boolean): boolean {
  try {
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- the app's own temp root or a folder it named, never a renderer path
      mkdirSync(path, { recursive, mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above
    const trust = folderTrust(lstatSync(path), uid);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above
    if (trust === "loose") chmodSync(path, 0o700);
    return trust !== "foreign";
  } catch {
    return false;
  }
}

/** How long a private root (`fallbackRoots`) is left even when empty: a run that just made it is about to put its folder in. */
const FALLBACK_GRACE_MS = 10 * 60_000;

/**
 * The private roots runs made beside `root` where it wasn't this user's
 * (`mkdtemp`: the root's name, "-" and six letters or digits). A crash
 * leaves them behind like any folder; the sweep takes their stale folders
 * (and them, once empty), where they're this user's own.
 */
export function fallbackRootNames(names: readonly string[], rootName: string): string[] {
  return names.filter((name) => name.length === rootName.length + 7 && name.startsWith(`${rootName}-`) && /^[A-Za-z0-9]{6}$/.test(name.slice(-6)));
}

function fallbackRoots(root: string): string[] {
  const parent = dirname(root);
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the system's temp folder the app's root is in, never a renderer path
    return fallbackRootNames(readdirSync(parent), basename(root)).map((name) => join(parent, name));
  } catch {
    return [];
  }
}

export interface TempSessions {
  /** A new path in this app's folder (made on first use), with this extension. */
  path(name: string): string;
  /** Remove what earlier runs left behind, sparing running apps' folders. */
  sweep(): void;
  /** Remove this app's folder (on quit). */
  remove(): void;
}

/**
 * This app's temp folders under `root`. `alsoSweep` are other roots its
 * earlier versions used: their leftovers are swept by the same rule, a
 * running app's folder spared. Only roots that are this user's own are
 * swept; where `root` isn't, the folder goes in one made for this run alone,
 * which later launches sweep too (`fallbackRootNames`).
 */
export function tempSessions(
  root: () => string,
  alsoSweep: () => readonly string[] = () => [],
  pid = process.pid,
  alive: (pid: number) => boolean = processAlive,
  uid: number | null = currentUid()
): TempSessions {
  let name: string | null = null;
  /** A private root of this run's own, once `root` turned out not to be this user's. */
  let fallback: string | null = null;
  const made = new Set<string>();
  const dir = (): string => {
    name ??= `${Date.now()}-${pid}`;
    // A private root that has gone (another launch swept it, a temp cleaner) or isn't this user's any more: never
    // written in again, nor made again under its name; a fresh one instead.
    if (fallback && !isOwn(fallback, uid)) fallback = null;
    let fresh = false;
    if (!fallback && !claim(root(), uid, true)) {
      fallback = mkdtempSync(`${root()}-`);
      fresh = true;
    }
    const path = join(fallback ?? root(), name);
    if (!claim(path, uid, false)) {
      // A private root made just now with no folder in it would sit empty, for a later launch to sweep: not kept.
      if (fresh && fallback) removeQuietly(fallback);
      if (fresh) fallback = null;
      throw new Error(`The temp folder ${path} isn't this app's own.`);
    }
    made.add(path);
    return path;
  };
  return {
    path: (file) => join(dir(), file),
    sweep: () => {
      const own = root();
      const current = fallback ?? own;
      const fallbacks = fallbackRoots(own);
      for (const dir of new Set([own, ...fallbacks, ...alsoSweep()])) {
        let entries: string[];
        let changed: number;
        try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- the app's own temp roots, never a renderer path
          const st = lstatSync(dir);
          if (folderTrust(st, uid) === "foreign") continue;
          changed = st.mtimeMs;
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above
          entries = readdirSync(dir);
        } catch {
          continue;
        }
        const stale = staleSessions(entries, dir === current ? name : null, pid, alive);
        for (const entry of stale) removeQuietly(join(dir, entry));
        // A crashed run's private root, left empty: gone too (this run's own holds its folder, never stale). Not one
        // made in the last minutes, which a run starting now may be about to put its folder in.
        const spent = fallbacks.includes(dir) && stale.length === entries.length && Date.now() - changed > FALLBACK_GRACE_MS;
        if (spent) removeQuietly(dir);
      }
    },
    remove: () => {
      // Only where the folder's root is still this user's: a root that went and came back as someone else's (or a
      // link) isn't removed through.
      for (const path of made) if (isOwn(dirname(path), uid)) removeQuietly(path);
      if (fallback && isOwn(fallback, uid)) removeQuietly(fallback);
    },
  };
}
