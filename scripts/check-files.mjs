#!/usr/bin/env bun
/**
 * Guards on what gets committed: secrets, key/credential files, and large or
 * binary files. Reads file contents from git (the index, or the commits being
 * pushed), never from the working tree, so it checks exactly what would land.
 *
 *   bun scripts/check-files.mjs --staged   # pre-commit: the staged files
 *   bun scripts/check-files.mjs --push     # pre-push: every commit being pushed
 *                                          # (catches `commit --no-verify`)
 *   bun scripts/check-files.mjs --all      # every tracked file (make ci)
 *
 * Secrets are found by secretlint (.secretlintrc.json), locally: nothing is
 * sent anywhere. A false positive can be silenced on its line with a
 * `secretlint-disable-line` comment; test data belongs in tests/fixtures/,
 * which is exempt from the secret, size and binary checks below.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { createEngine } from "@secretlint/node";

const MiB = 1024 * 1024;
const MAX_BYTES = 2 * MiB;
const MAX_FIXTURE_BYTES = 10 * MiB;

/** Test data: may be binary, large (to MAX_FIXTURE_BYTES), and hold fake secrets. */
const FIXTURE_DIRS = ["tests/fixtures/"];

/** Binary files that belong in the repo: images, fonts, and the AAF/Blender
 *  templates the exporters fill in (scripts/generate-*-scaffold.py). */
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns",
  ".woff", ".woff2", ".ttf", ".otf",
]);
const BINARY_FILES = new Set(["assets/aaf/scaffold.aaf", "assets/blend/scaffold.blend"]);

/** Names that are credentials by themselves, whatever they contain. */
const SENSITIVE_NAMES = [
  {
    test: (name) =>
      (name === ".env" || name.startsWith(".env.")) && !/\.(example|sample|template)$/.test(name),
    why: "an env file (use .env.example for a template)",
  },
  { test: (name) => /\.(p12|pfx|p8|pem|key|keystore|jks|mobileprovision|provisionprofile|keychain|keychain-db)$/i.test(name), why: "a key, certificate or signing file" },
  { test: (name) => /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name), why: "an SSH private key" },
  { test: (name) => /^(\.npmrc|\.netrc|\.pypirc|credentials\.json)$/.test(name), why: "a credentials file" },
];
/** Paths matching SENSITIVE_NAMES that are known not to be secrets. */
const SENSITIVE_ALLOW = new Set([]);

function git(args, input) {
  const res = spawnSync("git", args, {
    input,
    maxBuffer: 1024 * MiB,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString().trim()}`);
  }
  return res.stdout;
}

const SECRETLINT_CONFIG = ".secretlintrc.json";

/** "/source/flags" (secretlint's RegExp-like strings) -> RegExp. */
function toRegExp(spec) {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(spec);
  // eslint-disable-next-line security/detect-non-literal-regexp -- patterns from our own .secretlintrc.json
  return m ? new RegExp(m[1], m[2].replace("g", "")) : new RegExp(spec);
}

/** Our own pattern rules, to name a finding without printing the secret
 *  (secretlint masks the pattern name along with the value). */
const CUSTOM_PATTERNS = JSON.parse(readFileSync(SECRETLINT_CONFIG, "utf8"))
  .rules.filter((rule) => rule.id === "@secretlint/secretlint-rule-pattern")
  .flatMap((rule) => rule.options.patterns)
  .map(({ name, patterns }) => ({ name, regexps: patterns.map(toRegExp) }));

function describeFinding(message, sourceContent) {
  if (message.ruleId === "@secretlint/secretlint-rule-pattern") {
    const text = sourceContent.slice(message.range[0], message.range[1]);
    const pattern = CUSTOM_PATTERNS.find(({ regexps }) => regexps.some((re) => re.test(text)));
    return `a ${pattern?.name ?? "secret"}`;
  }
  const kind = message.ruleId.replace(/^@secretlint\/secretlint-rule-/, "");
  return `a secret (${kind}: ${message.messageId})`;
}

const isFixture = (path) => FIXTURE_DIRS.some((dir) => path.startsWith(dir));

/** NUL in the first 8000 bytes: git's own binary heuristic. */
const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

/** `[{ path, blob }]` for regular files in the index. */
function stagedEntries() {
  const out = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]).toString();
  const paths = out.split("\0").filter(Boolean);
  if (paths.length === 0) return [];
  const listing = git(["ls-files", "-s", "-z", "--", ...paths]).toString();
  return parseLsFiles(listing);
}

function allEntries() {
  return parseLsFiles(git(["ls-files", "-s", "-z"]).toString());
}

function parseLsFiles(listing) {
  const entries = [];
  for (const record of listing.split("\0").filter(Boolean)) {
    // "<mode> <blob> <stage>\t<path>"
    const [meta, path] = record.split("\t");
    const [mode, blob] = meta.split(" ");
    if (mode === "160000") continue; // submodule
    entries.push({ path, blob, symlink: mode === "120000" });
  }
  return entries;
}

/** Commits being pushed: pre-push passes "<local ref> <local sha> <remote ref>
 *  <remote sha>" lines on stdin. Run by hand, it falls back to HEAD. */
async function pushedEntries() {
  const ZERO = /^0+$/;
  let lines = [];
  if (!process.stdin.isTTY) {
    lines = (await new Response(Bun.stdin.stream()).text()).split("\n").filter(Boolean);
  }
  const tips = [];
  const excludes = [];
  if (lines.length === 0) {
    tips.push("HEAD");
  } else {
    for (const line of lines) {
      const [, localSha, , remoteSha] = line.split(" ");
      if (!localSha || ZERO.test(localSha)) continue; // deleting a remote branch
      tips.push(localSha);
      if (remoteSha && !ZERO.test(remoteSha) && objectExists(remoteSha)) excludes.push(`^${remoteSha}`);
    }
  }
  if (tips.length === 0) return { entries: [], commits: 0 };
  // Whatever is already on some remote was checked when it was pushed.
  const commits = git(["rev-list", ...tips, ...excludes, "--not", "--remotes"])
    .toString()
    .split("\n")
    .filter(Boolean);
  const seen = new Set();
  const entries = [];
  for (const commit of commits) {
    const out = git([
      "diff-tree", "-r", "--root", "--no-commit-id", "--diff-filter=ACMR", "-z", commit,
    ]).toString();
    // ":<old mode> <new mode> <old blob> <new blob> <status>\0<path>\0"
    const parts = out.split("\0").filter(Boolean);
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [, newMode, , blob] = parts[i].slice(1).split(" ");
      const path = parts[i + 1];
      if (newMode === "160000") continue;
      const key = `${blob}\0${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ path, blob, symlink: newMode === "120000", commit });
    }
  }
  return { entries, commits: commits.length };
}

function objectExists(sha) {
  return spawnSync("git", ["cat-file", "-e", sha]).status === 0;
}

/** Contents of many blobs in one `git cat-file --batch`. */
function readBlobs(blobs) {
  const unique = [...new Set(blobs)];
  const contents = new Map();
  if (unique.length === 0) return contents;
  const out = git(["cat-file", "--batch"], unique.join("\n") + "\n");
  let offset = 0;
  while (offset < out.length) {
    const newline = out.indexOf(10, offset);
    const [sha, type, size] = out.subarray(offset, newline).toString().split(" ");
    if (type === "missing") {
      offset = newline + 1;
      continue;
    }
    const start = newline + 1;
    const end = start + Number(size);
    contents.set(sha, out.subarray(start, end));
    offset = end + 1; // trailing LF
  }
  return contents;
}

function fileProblems({ path, symlink }, content) {
  const problems = [];
  const name = basename(path);
  const sensitive = SENSITIVE_NAMES.find(({ test }) => test(name));
  if (sensitive && !SENSITIVE_ALLOW.has(path)) {
    problems.push(`looks like ${sensitive.why}; keep it out of git`);
  }
  if (symlink) return problems;
  const fixture = isFixture(path);
  const limit = fixture ? MAX_FIXTURE_BYTES : MAX_BYTES;
  if (content.length > limit) {
    problems.push(
      `is ${(content.length / MiB).toFixed(1)} MiB, over the ${limit / MiB} MiB limit` +
        (fixture ? "" : " (test data goes in tests/fixtures/)")
    );
  }
  if (
    !fixture &&
    isBinary(content) &&
    !BINARY_EXTENSIONS.has(extname(path).toLowerCase()) &&
    !BINARY_FILES.has(path)
  ) {
    problems.push(
      "is a binary file (build output, a model, an archive?). Allowed binaries are " +
        "images and fonts, tests/fixtures/, and BINARY_FILES in scripts/check-files.mjs"
    );
  }
  return problems;
}

async function main() {
  const mode = process.argv.includes("--all")
    ? "all"
    : process.argv.includes("--push")
      ? "push"
      : "staged";
  let entries;
  let scope;
  if (mode === "all") {
    entries = allEntries();
    scope = "tracked files";
  } else if (mode === "push") {
    const pushed = await pushedEntries();
    entries = pushed.entries;
    scope = `files in ${pushed.commits} commit(s) being pushed`;
  } else {
    entries = stagedEntries();
    scope = "staged files";
  }
  if (entries.length === 0) return;

  const blobs = readBlobs(entries.map((entry) => entry.blob));
  const failures = [];
  const where = (entry) => (entry.commit ? `${entry.path} (in ${entry.commit.slice(0, 9)})` : entry.path);

  const toScan = [];
  for (const entry of entries) {
    const content = blobs.get(entry.blob) ?? Buffer.alloc(0);
    for (const problem of fileProblems(entry, content)) failures.push(`${where(entry)} ${problem}`);
    if (!entry.symlink && !isFixture(entry.path) && !isBinary(content) && content.length <= MAX_BYTES) {
      toScan.push({ entry, content: content.toString("utf8") });
    }
  }

  const engine = await createEngine({
    cwd: process.cwd(),
    configFilePath: SECRETLINT_CONFIG,
    formatter: "json",
    maskSecrets: true,
  });
  // Run in small batches: each call is cheap, but there can be thousands.
  for (let i = 0; i < toScan.length; i += 64) {
    const batch = toScan.slice(i, i + 64);
    const results = await Promise.all(
      batch.map(({ entry, content }) =>
        engine.executeOnContent({ content, filePath: entry.path }).then((r) => ({ entry, r }))
      )
    );
    for (const { entry, r } of results) {
      if (r.ok) continue;
      for (const result of JSON.parse(r.output)) {
        for (const message of result.messages) {
          const { line, column } = message.loc.start;
          const kind = describeFinding(message, result.sourceContent);
          failures.push(`${where(entry)}:${line}:${column} contains what looks like ${kind}`);
        }
      }
    }
  }

  if (failures.length === 0) {
    console.log(`[check-files] ${entries.length} ${scope}: no secrets, key files, or oversized/binary files.`);
    return;
  }
  console.error(`\n[check-files] Blocked: problems in the ${scope}.\n`);
  for (const failure of failures) console.error(`  ✖ ${failure}`);
  const hints = [""];
  if (mode === "push") {
    hints.push(
      "These are in commits, so fixing the working tree isn't enough: rewrite the",
      "commits that added them (e.g. `git rebase -i`) before pushing."
    );
  }
  hints.push(
    "A real secret that was ever committed or pushed should be rotated as well.",
    "False positive? Add a `secretlint-disable-line` comment on that line, or move",
    "test data to tests/fixtures/. To skip the hook once: --no-verify.",
    ""
  );
  console.error(hints.join("\n"));
  process.exit(1);
}

main().catch((err) => {
  console.error(`[check-files] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
