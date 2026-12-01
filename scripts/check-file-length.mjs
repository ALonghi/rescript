/**
 * Fails when a source file is longer than MAX_LINES. A file that long almost
 * always does more than one job; see "File length" in CLAUDE.md for how to
 * split one.
 *
 * Files that were already over the limit when the rule landed are listed in
 * scripts/file-length-baseline.json with their line count at the time. They
 * may shrink but never grow, and must come off the list once they're back
 * within the limit. Nothing is ever added to it.
 *
 *   bun scripts/check-file-length.mjs            check (part of `bun run check`)
 *   bun scripts/check-file-length.mjs --tighten  lower baseline counts to the
 *                                                current sizes, drop entries
 *                                                that are back within the limit
 *
 * Checks every tracked file plus new files git doesn't ignore, so a new file
 * fails before it's staged. Dependency-free, and runs on Node as well as Bun.
 * It's a script rather than ESLint's `max-lines` because ESLint skips
 * electron/ and CSS, and has no way to grandfather a file without editing it.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The one place the limit lives. */
export const MAX_LINES = 750;

export const BASELINE_PATH = "scripts/file-length-baseline.json";

/** Extensions of hand-written source files. */
export const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
];

/** Generated, vendored or fixture content: not code anyone maintains by hand. */
export const EXCLUDED_PREFIXES = [
  "node_modules/",
  ".next/",
  "out/",
  "dist/",
  "electron-dist/",
  "build/",
  "public/vendor/",
  "public/models/",
  "patches/",
  "tests/fixtures/",
];

export const EXCLUDED_FILES = ["next-env.d.ts"];

const GUIDE = 'See "File length" in CLAUDE.md.';

/** Lines as an editor numbers them: a trailing newline doesn't add one. */
export function countLines(text) {
  if (text.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return text.endsWith("\n") ? lines : lines + 1;
}

/** Whether `path` (repo-relative, forward slashes) is a source file to check. */
export function isCheckedPath(path) {
  if (EXCLUDED_FILES.includes(path)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  if (/\.min\.(js|css)$/.test(path)) return false;
  return SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
}

/**
 * The verdict for a set of measured files.
 *
 * @param {Record<string, number>} lengths line count per checked file
 * @param {Record<string, number>} baseline grandfathered files and their allowed count
 * @param {number} [limit]
 * @returns {{ errors: string[], notes: string[] }}
 */
export function checkFileLengths(lengths, baseline, limit = MAX_LINES) {
  const errors = [];
  const notes = [];

  for (const [path, lines] of Object.entries(lengths).sort(([a], [b]) => a.localeCompare(b))) {
    if (lines <= limit) continue;
    const allowed = baseline[path];
    if (allowed === undefined) {
      errors.push(
        `${path}: ${lines} lines, over the ${limit}-line limit. Split it by ` +
          `responsibility (subcomponents, hooks, store slices, pure helpers in ` +
          `their own modules) rather than adding it to the baseline. ${GUIDE}`
      );
    } else if (lines > allowed) {
      errors.push(
        `${path}: grew from ${allowed} to ${lines} lines. It's grandfathered ` +
          `over the ${limit}-line limit and may only shrink: move what you ` +
          `added (or more) into its own module. Proposed splits: ` +
          `docs/file-length-split-plan.md. ${GUIDE}`
      );
    } else if (lines < allowed) {
      notes.push(
        `${path}: down from ${allowed} to ${lines} lines. Lock that in with ` +
          `\`bun scripts/check-file-length.mjs --tighten\`.`
      );
    }
  }

  for (const [path, allowed] of Object.entries(baseline).sort(([a], [b]) => a.localeCompare(b))) {
    const lines = lengths[path];
    if (lines === undefined) {
      errors.push(
        `${BASELINE_PATH}: lists ${path} (${allowed} lines), which no longer ` +
          `exists or isn't checked. Remove the entry (\`bun ` +
          `scripts/check-file-length.mjs --tighten\` does it).`
      );
    } else if (lines <= limit) {
      errors.push(
        `${BASELINE_PATH}: ${path} is down to ${lines} lines, within the ` +
          `${limit}-line limit. Take it off the list so it can't grow back ` +
          `(\`bun scripts/check-file-length.mjs --tighten\` does it).`
      );
    }
  }

  return { errors, notes };
}

/**
 * The baseline with every count lowered to the file's current size and
 * entries that are gone or back within the limit dropped. Never raises a
 * count or adds a file.
 *
 * @param {Record<string, number>} lengths
 * @param {Record<string, number>} baseline
 * @param {number} [limit]
 * @returns {Record<string, number>}
 */
export function tightenBaseline(lengths, baseline, limit = MAX_LINES) {
  const next = {};
  for (const path of Object.keys(baseline).sort()) {
    const lines = lengths[path];
    if (lines === undefined || lines <= limit) continue;
    next[path] = Math.min(lines, baseline[path]);
  }
  return next;
}

/** Tracked files plus untracked ones git doesn't ignore. */
function listFiles(root) {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
  return [...new Set(out.split("\0").filter(Boolean))];
}

/** Line counts of every checked file under `root`. */
export function measure(root) {
  const lengths = {};
  for (const path of listFiles(root)) {
    if (!isCheckedPath(path)) continue;
    const abs = join(root, path);
    let text;
    try {
      if (!statSync(abs).isFile()) continue;
      text = readFileSync(abs, "utf8");
    } catch {
      continue; // Tracked but deleted in the working tree.
    }
    if (text.includes("\0")) continue; // Binary despite the extension.
    lengths[path] = countLines(text);
  }
  return lengths;
}

function readBaseline(root) {
  let raw;
  try {
    raw = readFileSync(join(root, BASELINE_PATH), "utf8");
  } catch {
    return {};
  }
  const parsed = JSON.parse(raw);
  return parsed.files ?? {};
}

function writeBaseline(root, files) {
  const body = {
    comment:
      `Files over the ${MAX_LINES}-line limit when the rule landed. Counts may ` +
      `only go down; remove a file once it is within the limit. Never add ` +
      `one. See "File length" in CLAUDE.md.`,
    files,
  };
  writeFileSync(join(root, BASELINE_PATH), JSON.stringify(body, null, 2) + "\n");
}

/** The top of the git checkout containing `dir`, so paths match the baseline. */
function repoRoot(dir) {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).trim();
}

/**
 * Runs the check (or `--tighten`) on the repo containing `root`.
 *
 * @param {{ root?: string, argv?: string[], log?: (s: string) => void, error?: (s: string) => void }} [options]
 * @returns {number} exit code
 */
export function run({
  root: start = process.cwd(),
  argv = [],
  log = console.log,
  error = console.error,
} = {}) {
  const root = repoRoot(start);
  const lengths = measure(root);
  const baseline = readBaseline(root);

  if (argv.includes("--tighten")) {
    const next = tightenBaseline(lengths, baseline);
    writeBaseline(root, next);
    log(`Wrote ${BASELINE_PATH} (${Object.keys(next).length} grandfathered files).`);
    return 0;
  }

  const { errors, notes } = checkFileLengths(lengths, baseline);
  for (const note of notes) log(`note: ${note}`);
  if (errors.length > 0) {
    error(`File length check failed (limit ${MAX_LINES} lines):\n`);
    for (const message of errors) error(`  ✗ ${message}\n`);
    return 1;
  }
  const checked = Object.keys(lengths).length;
  const grandfathered = Object.keys(baseline).length;
  log(
    `File length: ${checked} source files within ${MAX_LINES} lines ` +
      `(${grandfathered} grandfathered, none grown).`
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run({ argv: process.argv.slice(2) });
}
