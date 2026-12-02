import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  cacheEntries,
  gitBlobHash,
  modifiedEntries,
  patchedFiles,
  run,
} from "../scripts/repair-patch-cache.mjs";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

// The blob hash is git's, so it matches the `index` lines `bun patch` writes.
const sample = "export const x = 1;\n";
const gitHash = execFileSync("git", ["hash-object", "--stdin"], { input: sample, encoding: "utf8" });
assert(gitBlobHash(Buffer.from(sample)) === gitHash.trim(), "blob hash matches git hash-object");

// Every patch in patches/ parses to at least one file with a full hash, so
// the repair can actually check it (a hand-written patch without `index`
// lines would silently be skipped).
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
for (const [spec, path] of Object.entries<string>(pkg.patchedDependencies ?? {})) {
  const files = patchedFiles(readFileSync(path, "utf8"));
  assert(files.length > 0, `${spec}: ${path} lists no files`);
  for (const file of files) assert(/^[0-9a-f]{40}$/.test(file.blob), `${spec}: ${file.path} has no full hash`);
}

const root = mkdtempSync(join(tmpdir(), "rescript-patch-cache-"));
const write = (path: string, contents: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
};

try {
  const pristine = "const a = 1;\n";
  const patch = [
    "diff --git a/dist/index.js b/dist/index.js",
    `index ${gitBlobHash(Buffer.from(pristine))}..${"1".repeat(40)} 100644`,
    "--- a/dist/index.js",
    "+++ b/dist/index.js",
    "@@ -1 +1 @@",
    "-const a = 1;",
    "+const a = 2;",
    "diff --git a/dist/new.js b/dist/new.js",
    "new file mode 100644",
    `index 0000000000000000000000000000000000000000..${"2".repeat(40)}`,
    "",
  ].join("\n");
  assert(patchedFiles(patch).length === 1, "a file the patch creates isn't checked");

  write("project/patches/scoped.patch", patch);
  write("project/patches/plain.patch", patch);
  write(
    "project/package.json",
    JSON.stringify({
      patchedDependencies: {
        "@scope/pkg@1.0.0": "patches/scoped.patch",
        "plain@2.0.0": "patches/plain.patch",
      },
    })
  );

  // Pristine entries, a patched copy Bun made itself, and another version.
  write("cache/@scope/pkg@1.0.0@@@1/dist/index.js", pristine);
  write("cache/@scope/pkg@1.0.0@@@1_patch_hash=abc/dist/index.js", "const a = 2;\n");
  write("cache/@scope/pkg@1.0.01@@@1/dist/index.js", "unrelated\n");
  write("cache/plain@2.0.0@@@1/dist/index.js", pristine);
  const cache = join(root, "cache");
  const project = join(root, "project");
  const readPatch = (path: string) => readFileSync(join(project, path), "utf8");
  const patched = JSON.parse(readFileSync(join(project, "package.json"), "utf8")).patchedDependencies;

  const scoped = cacheEntries(cache, "@scope/pkg@1.0.0");
  assert(scoped.length === 1 && scoped[0].endsWith("@scope/pkg@1.0.0@@@1"), `entries: ${scoped}`);
  assert(cacheEntries(cache, "missing@1.0.0").length === 0, "no entry, no match");
  assert(modifiedEntries(cache, patched, readPatch).length === 0, "pristine cache is left alone");

  const logs: string[] = [];
  const quiet = { log: (s: string) => logs.push(s), warn: () => {} };
  assert(run({ root: project, cacheDir: cache, ...quiet }) === 0 && logs.length === 0, "no-op run is silent");

  // patch-package wrote through the hard link into one entry.
  write("cache/@scope/pkg@1.0.0@@@1/dist/index.js", "const a = 2;\n");
  const found = modifiedEntries(cache, patched, readPatch);
  assert(found.length === 1 && found[0].spec === "@scope/pkg@1.0.0", "modified entry found");
  assert(found[0].file === "dist/index.js", "names the modified file");

  assert(run({ root: project, cacheDir: cache, ...quiet }) === 0, "repair succeeds");
  assert(!existsSync(join(cache, "@scope/pkg@1.0.0@@@1")), "modified entry removed");
  assert(existsSync(join(cache, "@scope/pkg@1.0.0@@@1_patch_hash=abc")), "Bun's patched copy kept");
  assert(existsSync(join(cache, "@scope/pkg@1.0.01@@@1")), "other version kept");
  assert(existsSync(join(cache, "plain@2.0.0@@@1")), "pristine package kept");
  assert(logs.join("").includes("@scope/pkg@1.0.0"), "says what it removed");

  // A file the patch changes that's missing from the entry is just as wrong.
  rmSync(join(cache, "plain@2.0.0@@@1/dist/index.js"));
  assert(modifiedEntries(cache, patched, readPatch).length === 1, "missing file counts as modified");
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("patch cache repair: all tests passed");
