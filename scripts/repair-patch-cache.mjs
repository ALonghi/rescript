#!/usr/bin/env bun
/**
 * Removes Bun cache entries for patched dependencies that were modified in
 * place, so `bun install` downloads clean copies. `make setup` runs it before
 * `bun install`.
 *
 * Why: until Rescript moved to Bun's `patchedDependencies`, patch-package
 * patched node_modules from `postinstall`. On Linux, Bun hard-links packages
 * from its global cache, so those writes changed the cache entry itself
 * (`<cache>/@ffmpeg/ffmpeg@0.12.15@@@1/...`). Bun builds a patched package by
 * copying that entry and applying our patch, which then fails with "hunk #1
 * does not apply" because the patch is already in it. A `preinstall` script
 * can't fix that: Bun runs it after extracting and patching.
 *
 * Detection is exact, not a guess: every patch file `bun patch` writes records
 * the git blob hash of each file it changes (`index <before>..<after>`). A cache
 * entry whose file doesn't hash to `<before>` isn't the published package.
 * Removing the entry is safe: Bun re-downloads it and checks its integrity
 * hash, and other checkouts' node_modules keep their own links to the old files.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The files a patch changes, with the git blob hash each one starts from. */
export function patchedFiles(patchText) {
  const files = [];
  let path = null;
  for (const line of patchText.split("\n")) {
    const diff = /^diff --git a\/(\S+) b\/\S+$/.exec(line);
    if (diff) {
      path = diff[1];
      continue;
    }
    const index = /^index ([0-9a-f]{7,40})\.\.[0-9a-f]+/.exec(line);
    if (index && path) {
      // All zeros: the patch creates the file, so there's nothing to compare.
      if (!/^0+$/.test(index[1])) files.push({ path, blob: index[1] });
      path = null;
    }
  }
  return files;
}

/** `git hash-object` of a file's contents. */
export function gitBlobHash(contents) {
  return createHash("sha1").update(`blob ${contents.length}\0`).update(contents).digest("hex");
}

/** Cache directories holding the unpatched `name@version` (not `_patch_hash=` ones). */
export function cacheEntries(cacheDir, spec) {
  const at = spec.lastIndexOf("@");
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  const dir = join(cacheDir, dirname(name));
  if (!existsSync(dir)) return [];
  const prefix = `${basename(name)}@${version}@@@`;
  return readdirSync(dir)
    .filter((entry) => entry.startsWith(prefix) && /^\d+$/.test(entry.slice(prefix.length)))
    .map((entry) => join(dir, entry));
}

/**
 * Cache entries of patched dependencies whose files don't match what the patch
 * was cut against. `patchedDependencies` is package.json's field; `readPatch`
 * returns a patch file's text given its path from that field.
 */
export function modifiedEntries(cacheDir, patchedDependencies, readPatch) {
  const found = [];
  for (const [spec, patchPath] of Object.entries(patchedDependencies)) {
    const files = patchedFiles(readPatch(patchPath));
    for (const entry of cacheEntries(cacheDir, spec)) {
      const file = files.find(({ path, blob }) => {
        const full = join(entry, path);
        return !existsSync(full) || !gitBlobHash(readFileSync(full)).startsWith(blob);
      });
      if (file) found.push({ spec, entry, file: file.path });
    }
  }
  return found;
}

function bunCacheDir() {
  return execFileSync("bun", ["pm", "cache"], { encoding: "utf8" }).trim();
}

/**
 * @param {{ root?: string, cacheDir?: string, log?: (s: string) => void, warn?: (s: string) => void }} [options]
 *   `cacheDir` defaults to `bun pm cache` (which honours BUN_INSTALL_CACHE_DIR).
 */
export function run({
  root = process.cwd(),
  cacheDir = undefined,
  log = (s) => console.log(s),
  warn = (s) => console.warn(s),
} = {}) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const patched = pkg.patchedDependencies ?? {};
  if (Object.keys(patched).length === 0) return 0;
  try {
    cacheDir ??= bunCacheDir();
  } catch (err) {
    warn(`[repair-patch-cache] couldn't find Bun's cache (${err.message}); skipping.`);
    return 0;
  }
  if (!cacheDir || !existsSync(cacheDir)) return 0;

  const readPatch = (path) => readFileSync(join(root, path), "utf8");
  for (const { spec, entry, file } of modifiedEntries(cacheDir, patched, readPatch)) {
    rmSync(entry, { recursive: true, force: true });
    log(
      `[repair-patch-cache] ${spec}: ${file} in Bun's cache had been modified in place ` +
        `(patch-package used to write through Bun's hard links). Removed ${entry} ` +
        `so bun install downloads a clean copy to patch.`
    );
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run();
}
