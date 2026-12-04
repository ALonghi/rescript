/**
 * The desktop app's temp files: one folder per running app under a root
 * per user (`$TMPDIR/rescript-media-<uid>`, `tempRootName`), named
 * `<start ms>-<pid>`, removed on quit.
 *
 * A crash or force-quit skips the quit, so each launch sweeps the folders
 * left behind. Folders of an app still running are not left behind: the
 * single-instance lock (electron/main.ts) is per user-data folder, so a dev
 * build, a second install or `--user-data-dir` runs beside this one on the
 * same root, and its folder can hold a render waiting for Save….
 *
 * No runtime import of "electron" here, so tests/temp-sessions-test.ts runs
 * it under plain Bun.
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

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

/**
 * The root the app's folders go in, under the system's temp folder. One per
 * user: on Linux that's a shared /tmp, where another user's root isn't
 * writable. Windows has no uid (null), and a temp folder per user.
 */
export function tempRootName(uid: number | null = process.getuid?.() ?? null): string {
  return uid === null ? LEGACY_ROOT_NAME : `${LEGACY_ROOT_NAME}-${uid}`;
}

export interface TempSessions {
  /** A new path in this app's folder (made on first use), with this extension. */
  path(name: string): string;
  /** Remove what earlier runs left behind, sparing running apps' folders. */
  sweep(): void;
  /** Remove this app's folder (on quit). */
  remove(): void;
}

/** The root before it was per user, which earlier versions' leftovers (and a running earlier version's folder) are in. */
export const LEGACY_ROOT_NAME = "rescript-media";

/**
 * This app's temp folders under `root`. `alsoSweep` are other roots its
 * earlier versions used: their leftovers are swept by the same rule, a
 * running app's folder spared.
 */
export function tempSessions(
  root: () => string,
  alsoSweep: () => readonly string[] = () => [],
  pid = process.pid,
  alive: (pid: number) => boolean = processAlive
): TempSessions {
  let name: string | null = null;
  const dir = (): string => {
    name ??= `${Date.now()}-${pid}`;
    const path = join(root(), name);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the app's own temp root and a name it made, never a renderer path
    mkdirSync(path, { recursive: true });
    return path;
  };
  return {
    path: (file) => join(dir(), file),
    sweep: () => {
      const own = root();
      for (const dir of new Set([own, ...alsoSweep()])) {
        let entries: string[];
        try {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- the app's own temp roots, never a renderer path
          entries = readdirSync(dir);
        } catch {
          continue;
        }
        for (const stale of staleSessions(entries, dir === own ? name : null, pid, alive)) removeQuietly(join(dir, stale));
      }
    },
    remove: () => {
      if (name) removeQuietly(join(root(), name));
    },
  };
}
