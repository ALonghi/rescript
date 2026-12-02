#!/usr/bin/env bun
/**
 * Offline tripwires for what the build downloads and runs. Fast (no network),
 * so it runs on every commit:
 *
 *  - The native ffmpeg shipped in the desktop app stays pinned: a fixed release
 *    tag, a SHA-256 for every asset of every target, and every download in
 *    scripts/fetch-ffmpeg.mjs goes through the checksum check.
 *  - So do the Noto caption fonts (scripts/fetch-caption-fonts.mjs): URLs at
 *    fixed commits, and a SHA-256 checked before each file is kept.
 *  - Dependencies come from the npm registry with an integrity hash: no git,
 *    tarball-URL or file: specs in package.json, nothing but registry entries
 *    with sha512 in bun.lock.
 *  - GitHub Actions are pinned to a commit SHA (the release job holds the
 *    signing and notarization secrets; a moved tag would run with them).
 *  - Nothing pipes a download into a shell.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ASSETS, RELEASE_TAG, TARGETS } from "./fetch-ffmpeg.mjs";
import {
  FONTS as CAPTION_FONTS,
  NOTO_CJK_COMMIT,
  NOTO_SCRIPTS_COMMIT,
} from "./fetch-caption-fonts.mjs";

const problems = [];
const fail = (message) => problems.push(message);
const read = (path) => readFileSync(path, "utf8");

// --- Native ffmpeg ---------------------------------------------------------
{
  if (!/^b\d+\.\d+\.\d+$/.test(RELEASE_TAG)) {
    fail(`fetch-ffmpeg.mjs: RELEASE_TAG "${RELEASE_TAG}" isn't a fixed release tag`);
  }
  for (const [target, asset] of Object.entries(TARGETS)) {
    if (!ASSETS[asset]) fail(`fetch-ffmpeg.mjs: target ${target} -> ${asset} has no pinned digests`);
  }
  for (const [asset, digests] of Object.entries(ASSETS)) {
    for (const kind of ["binary", "license", "readme"]) {
      if (!/^[0-9a-f]{64}$/.test(digests[kind] ?? "")) {
        fail(`fetch-ffmpeg.mjs: ${asset}.${kind} isn't pinned to a SHA-256`);
      }
    }
  }
  // Every network read goes download() -> fetchVerified(), which compares the
  // digest. A second fetch() or download() call would be one that doesn't.
  const source = read("scripts/fetch-ffmpeg.mjs");
  const count = (re) => source.match(re)?.length ?? 0;
  if (count(/\bfetch\(/g) !== 1 || count(/\bdownload\(/g) !== 2) {
    fail(
      "fetch-ffmpeg.mjs: downloads must go through fetchVerified() (expected one fetch() " +
        "in download(), and download() called only from fetchVerified())"
    );
  }
  if (!/actual !== expected/.test(source)) {
    fail("fetch-ffmpeg.mjs: fetchVerified() no longer compares the SHA-256");
  }
}

// --- Caption fonts ---------------------------------------------------------
{
  for (const commit of [NOTO_CJK_COMMIT, NOTO_SCRIPTS_COMMIT]) {
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      fail(`fetch-caption-fonts.mjs: "${commit}" isn't a commit SHA`);
    }
  }
  for (const font of CAPTION_FONTS) {
    if (!/^[0-9a-f]{64}$/.test(font.sha256 ?? "")) {
      fail(`fetch-caption-fonts.mjs: ${font.file} isn't pinned to a SHA-256`);
    }
    const pinned = [NOTO_CJK_COMMIT, NOTO_SCRIPTS_COMMIT].some((c) => font.url.includes(`/${c}/`));
    if (!font.url.startsWith("https://") || !pinned) {
      fail(`fetch-caption-fonts.mjs: ${font.file} isn't fetched at a pinned commit`);
    }
  }
  const source = read("scripts/fetch-caption-fonts.mjs");
  if ((source.match(/\bfetch\(/g)?.length ?? 0) !== 1 || !/actual !== expected/.test(source)) {
    fail("fetch-caption-fonts.mjs: every download must be checked against its SHA-256");
  }
}

// --- npm dependencies ------------------------------------------------------
{
  const pkg = JSON.parse(read("package.json"));
  // eslint-disable-next-line security/detect-unsafe-regex -- anchored, bounded repeats, on package.json version strings
  const registrySpec = /^(?:[~^]|>=|<=|[<>]=?)?\d+(?:\.\d+){0,2}(?:-[\w.]+)?$|^npm:[@\w./-]+@[~^]?\d/;
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "overrides"]) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (typeof spec !== "string" || !registrySpec.test(spec)) {
        fail(`package.json ${field}.${name}: "${spec}" isn't a registry version range`);
      }
    }
  }

  const lock = read("bun.lock");
  const start = lock.indexOf('"packages": {');
  let entries = 0;
  for (const line of lock.slice(start).split("\n")) {
    // `"key": ["name@version", "", {deps}, "sha512-…"]` for a registry package.
    // Git, GitHub and tarball sources put an object (not "") second, so match
    // any entry and then insist on the registry shape.
    const m = /^ {4}"([^"]+)": \["([^"]+)", (.)/.exec(line);
    if (!m) continue;
    entries++;
    const [, key, resolved] = m;
    const registry = line.startsWith(`"", `, m.index + m[0].length - 1);
    if (!registry || /@(?:git\+|github:|https?:|file:|link:)/.test(resolved)) {
      fail(`bun.lock: ${key} resolves outside the npm registry (${resolved})`);
    } else if (!line.includes('"sha512-')) {
      fail(`bun.lock: ${key} has no sha512 integrity hash`);
    }
  }
  if (entries === 0) fail("bun.lock: couldn't find any package entries (format changed?)");
}

// --- GitHub Actions --------------------------------------------------------
{
  const dir = ".github/workflows";
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    read(join(dir, file))
      .split("\n")
      .forEach((line, i) => {
        const m = /^\s*-?\s*uses:\s*([^\s#]+)/.exec(line);
        if (!m || m[1].startsWith("./") || m[1].startsWith("docker://")) return;
        if (!/@[0-9a-f]{40}$/.test(m[1])) {
          fail(`${dir}/${file}:${i + 1}: pin ${m[1]} to a commit SHA (keep the tag in a comment)`);
        }
      });
  }
}

// --- Download-and-run --------------------------------------------------------
{
  const filesIn = (dir) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(dir, entry.name));
  const files = [
    "Makefile",
    "package.json",
    ...filesIn(".githooks"),
    ...filesIn("scripts"),
    ...filesIn(".github/workflows"),
  ];
  for (const file of files) {
    read(file)
      .split("\n")
      .forEach((line, i) => {
        // eslint-disable-next-line security/detect-unsafe-regex -- one line of our own scripts at a time
        if (/\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b|\biex\b.*\b(?:iwr|Invoke-WebRequest)\b/i.test(line)) {
          fail(`${file}:${i + 1}: pipes a download into a shell; download, verify, then run`);
        }
      });
  }
}

if (problems.length > 0) {
  console.error("\n[check-supply-chain] Blocked:\n");
  for (const problem of problems) console.error(`  ✖ ${problem}`);
  console.error("\nSkip the hook once with --no-verify.\n");
  process.exit(1);
}
console.log(
  "[check-supply-chain] ffmpeg and caption-font pins, registry-only dependencies and pinned Actions: ok."
);
