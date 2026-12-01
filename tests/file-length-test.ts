import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BASELINE_PATH,
  checkFileLengths,
  countLines,
  isCheckedPath,
  MAX_LINES,
  run,
  tightenBaseline,
} from "../scripts/check-file-length.mjs";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const LIMIT = MAX_LINES;
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n") + "\n";

// Line counting matches what an editor shows.
assert(countLines("") === 0, "empty file");
assert(countLines("a") === 1, "no trailing newline");
assert(countLines("a\n") === 1, "trailing newline doesn't add a line");
assert(countLines("a\nb") === 2, "two lines");
assert(countLines("a\n\n") === 2, "blank last line counts");
assert(countLines(lines(LIMIT + 1)) === LIMIT + 1, "generated lines");

// Which files are checked: all hand-written source, wherever it lives.
for (const path of [
  "electron/main.ts",
  "scripts/build-electron.mjs",
  "scripts/after-pack.cjs",
  "workers/transcription.worker.ts",
  "tests/blend-test.ts",
  "components/Timeline.tsx",
  "app/globals.css",
  "types/assets.d.ts",
]) {
  assert(isCheckedPath(path), `checks ${path}`);
}
for (const path of [
  "bun.lock",
  "package.json",
  "tests/fixtures/testaudio_44100_test01_20s.wav",
  "tests/fixtures/big.ts",
  "public/vendor/ort/ort.mjs",
  "electron-dist/main.js",
  "out/index.js",
  ".next/server/app.js",
  "node_modules/zustand/index.js",
  "next-env.d.ts",
  "public/og.png",
  "lib/vendor.min.js",
]) {
  assert(!isCheckedPath(path), `skips ${path}`);
}

// Within the limit passes; one line over fails with an actionable message.
{
  const ok = checkFileLengths({ "lib/a.ts": 10, "lib/b.ts": LIMIT }, {});
  assert(ok.errors.length === 0, "at the limit passes");

  const over = checkFileLengths({ "lib/a.ts": LIMIT + 1 }, {});
  assert(over.errors.length === 1, "one over fails");
  assert(over.errors[0].includes("lib/a.ts"), "names the file");
  assert(over.errors[0].includes(`${LIMIT + 1} lines`), "gives the count");
  assert(over.errors[0].includes("CLAUDE.md"), "points at the guide");
}

// A grandfathered file may stay put or shrink, never grow.
{
  const baseline = { "lib/store.ts": 1201 };
  assert(checkFileLengths({ "lib/store.ts": 1201 }, baseline).errors.length === 0, "unchanged passes");

  const shrunk = checkFileLengths({ "lib/store.ts": 1100 }, baseline);
  assert(shrunk.errors.length === 0, "shrinking passes");
  assert(shrunk.notes.length === 1 && shrunk.notes[0].includes("--tighten"), "suggests tightening");

  const grown = checkFileLengths({ "lib/store.ts": 1202 }, baseline);
  assert(grown.errors.length === 1, "growth by one line fails");
  assert(grown.errors[0].includes("grew from 1201 to 1202"), "says how much it grew");

  // The baseline only covers the file it names.
  const other = checkFileLengths({ "lib/store.ts": 1201, "lib/other.ts": LIMIT + 1 }, baseline);
  assert(other.errors.length === 1 && other.errors[0].startsWith("lib/other.ts"), "others get the hard limit");
}

// Stale baseline entries fail so the list keeps shrinking.
{
  const baseline = { "lib/store.ts": 1201, "lib/gone.ts": 900 };
  const result = checkFileLengths({ "lib/store.ts": LIMIT }, baseline);
  assert(result.errors.length === 2, "both stale entries flagged");
  assert(result.errors.some((e) => e.includes("lib/store.ts is down to 750")), "back within limit");
  assert(result.errors.some((e) => e.includes("lib/gone.ts") && e.includes("no longer exists")), "deleted file");
}

// Tightening only ever lowers counts and drops entries.
{
  const next = tightenBaseline(
    { "a.ts": 900, "b.ts": 1200, "c.ts": 700 },
    { "a.ts": 1000, "b.ts": 1100, "c.ts": 800, "gone.ts": 900 }
  );
  assert(JSON.stringify(next) === JSON.stringify({ "a.ts": 900, "b.ts": 1100 }), JSON.stringify(next));
}

// End to end, on a scratch git repo: the files git would see, the baseline on
// disk, and --tighten rewriting it.
{
  const root = mkdtempSync(join(tmpdir(), "file-length-"));
  const write = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const quiet = { log: () => {}, error: () => {} };
  // Under the pre-commit hook, git exports GIT_DIR, GIT_INDEX_FILE and friends
  // pointing at the real repository. Left in place, every git command below
  // (run() included) would act on that repository instead of the scratch one,
  // and `git init` would re-initialize it as bare. Drop them for this process.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) delete process.env[key];
  }
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" });
    assert(realpathSync(top.trim()) === realpathSync(root), "scratch repo is isolated");
    write(".gitignore", "ignored/\n");
    write("lib/small.ts", lines(20));
    write("lib/big.ts", lines(1000));
    write("tests/fixtures/huge.ts", lines(5000));
    write("ignored/huge.ts", lines(5000));
    write("lib/binary.ts", Buffer.from([0, 1, 2, 10, 10, 10]));
    write(BASELINE_PATH, JSON.stringify({ files: { "lib/big.ts": 1000 } }));

    assert(run({ root, ...quiet }) === 0, "clean repo passes");
    // Run from a subdirectory, paths and the baseline still resolve from the top.
    assert(run({ root: join(root, "lib"), ...quiet }) === 0, "works from a subdirectory");

    // A new, unstaged file over the limit fails before it's committed.
    write("electron/new.ts", lines(LIMIT + 1));
    const errors: string[] = [];
    assert(run({ root, log: () => {}, error: (s) => errors.push(s) }) === 1, "new 751-line file fails");
    assert(errors.join("").includes("electron/new.ts: 751 lines"), errors.join(""));
    write("electron/new.ts", lines(LIMIT));
    assert(run({ root, ...quiet }) === 0, "750 lines passes");

    write("lib/big.ts", lines(1001));
    assert(run({ root, ...quiet }) === 1, "grandfathered growth fails");

    write("lib/big.ts", lines(900));
    assert(run({ root, ...quiet }) === 0, "shrinking passes");
    assert(run({ root, argv: ["--tighten"], ...quiet }) === 0, "tighten runs");
    const tightened = JSON.parse(readFileSync(join(root, BASELINE_PATH), "utf8"));
    assert(tightened.files["lib/big.ts"] === 900, "tighten lowered the count");

    write("lib/big.ts", lines(LIMIT));
    assert(run({ root, ...quiet }) === 1, "stale baseline entry fails");
    run({ root, argv: ["--tighten"], ...quiet });
    assert(run({ root, ...quiet }) === 0, "tighten clears the stale entry");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("file length check: all tests passed");
