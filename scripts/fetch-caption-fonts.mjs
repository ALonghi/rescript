#!/usr/bin/env node
/**
 * Download the Noto fallback fonts burned-in captions draw other scripts with:
 * Noto Sans CJK for Chinese, Japanese and Korean, and a Noto Sans per script
 * for Arabic, Hebrew, the Indic scripts, Thai, … (`FALLBACK_FONTS` in
 * lib/captionFonts.ts).
 *
 * The four styled caption fonts are small and live in git
 * (assets/caption-fonts/). These are 23 MB together — the CJK one alone three
 * times the whole repository — so, like the native ffmpeg
 * (scripts/fetch-ffmpeg.mjs), each is fetched at a pinned commit, verified
 * against its SHA-256, and kept out of git (.gitignore). It is written next to the other fonts, so everything
 * that ships them picks it up unchanged: copy-assets (the web build),
 * electron-builder's extraResources (the desktop app) and the dev native
 * engine.
 *
 *   bun scripts/fetch-caption-fonts.mjs             # fetch, fail if it can't
 *   bun scripts/fetch-caption-fonts.mjs --optional  # dev: warn and go on offline
 *
 * Re-running is cheap: a file whose hash already matches is left alone. The
 * app works without them: exports draw those scripts as boxes, and the caption
 * panel and Export dialog warn about them.
 */
import { createHash } from "node:crypto";
import { replaceFile } from "./sync-assets.mjs";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** notofonts/noto-cjk at Sans2.004 + fixes (2024-09-19). */
export const NOTO_CJK_COMMIT = "f8d157532fbfaeda587e826d4cd5b21a49186f7c";
/** notofonts/notofonts.github.io: static builds of every Noto script family (2026-12-01). */
export const NOTO_SCRIPTS_COMMIT = "7a35fe3411ec512a8a0ed9f9e7ace74a24ea3444";

/** One script's Noto Sans Bold, from the static hinted builds. */
function script(name, sha256) {
  const file = `NotoSans${name}-Bold.ttf`;
  return {
    file,
    url: `https://github.com/notofonts/notofonts.github.io/raw/${NOTO_SCRIPTS_COMMIT}/fonts/NotoSans${name}/hinted/ttf/${file}`,
    sha256,
  };
}

export const FONTS = [
  {
    file: "NotoSansCJK-Bold.ttc",
    url: `https://github.com/notofonts/noto-cjk/raw/${NOTO_CJK_COMMIT}/Sans/OTC/NotoSansCJK-Bold.ttc`,
    sha256: "faa5f3656a78b2e2d450d27fe8382c778bc2b6bb5ea29c986664a6a435056ceb",
  },
  script("Arabic", "4e5462d2e8be880317b9f49b5b2da109ddb6a3563d91cc604b67f3535832a555"),
  script("Armenian", "58e4529f7f44d1fcfbd5d81d446b656f1230267ebfa96f8006956f18fbe4bbe2"),
  script("Bengali", "923c6a4c2eb618a57ed83f4bca855b4f5287b87906a4d9df40a2ffa8ebd8c2e8"),
  script("Devanagari", "6a09c8d797cfc803d32cdc731e809424d74cbaff59f503de34ade421a08e5bc2"),
  script("Ethiopic", "b45f16db963a94ccb6590b65d3b0e48f55cde011f7c0d4f3c00531e6b8500d6f"),
  script("Georgian", "a7f6bc365b7c33372e9ff0b0422f35dad52df501a8fcd4e8766cefa430508693"),
  script("Gujarati", "7c1da9cad53f83804a330bad413b015987f4b6520da54263b0e39b7b8736525b"),
  script("Gurmukhi", "4f1bb4b1a05a0ebe1520678132a9448fce8f1741552c5292d7df7a7786d2c956"),
  script("Hebrew", "da9226e886c245a7e11673c24dec82bded64d8574c1e1f03983bf89297d2aaa8"),
  script("Kannada", "3db1507b3f856185fc7c00dc0addfd4797a8ea6955b86d1d21fa659cc9d5e849"),
  script("Khmer", "17e5bb518c0ea3d998d42bf920d0771a79dc6f3c12c5d9f3c122c7e6c8ce3076"),
  script("Lao", "18e3bf1443320fa807f9b85a9971d2bc3efe28b41bb96f75fde2096acb316709"),
  script("Malayalam", "d5c52d4fdf019feb21cdb748573308fa5fdd94a81d5bc71c603c076207039590"),
  script("Myanmar", "99a8c6768416747653232ded39292e789ca579f4272adfb2886f6aa219d20302"),
  script("Sinhala", "e1f8867effb18940b02173a120641e526e5aaa8efc176870e62b2d49b1e6fd3f"),
  script("Tamil", "683682d585698b8b44da066d4903762d8aaa471bdffb919ac869753689ba3950"),
  script("Telugu", "ec98c4f82abfe52ebe00be298d39c469deb86cf027929987759ba1eab361fbb4"),
  script("Thai", "2ac6c6e8a478e23b15f76e4894af1fa2210f8f350e4e6e54aad530bec03efbfb"),
];

export const FONT_DIR = join(root, "assets", "caption-fonts");
const PUBLIC_DIR = join(root, "public", "vendor", "caption-fonts");

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function fetchFont({ file, url, sha256: expected }) {
  const dst = join(FONT_DIR, file);
  if (existsSync(dst) && sha256(readFileSync(dst)) === expected) {
    console.log(`[fetch-caption-fonts] ${file}: up to date`);
  } else {
    console.log(`[fetch-caption-fonts] ${file}: downloading`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`GET ${url} → ${res.status} ${res.statusText}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const actual = sha256(buf);
    if (actual !== expected) {
      throw new Error(`Checksum mismatch for ${url}: expected ${expected}, got ${actual}`);
    }
    mkdirSync(FONT_DIR, { recursive: true });
    writeFileSync(`${dst}.partial`, buf);
    renameSync(`${dst}.partial`, dst);
  }
  // copy-assets ran at install time, possibly before this; serve it too.
  mkdirSync(PUBLIC_DIR, { recursive: true });
  replaceFile(dst, join(PUBLIC_DIR, file));
}

/**
 * Serve the fonts already in git too. copy-assets does it on install, but a
 * checkout that pulled new caption fonts without reinstalling would otherwise
 * serve none, and the preview would fall back to system faces. Every script
 * that starts the app runs this one, so it keeps them in step.
 */
function syncCommittedFonts() {
  mkdirSync(PUBLIC_DIR, { recursive: true });
  for (const file of readdirSync(FONT_DIR)) {
    if (/\.(ttf|ttc|txt)$/.test(file)) replaceFile(join(FONT_DIR, file), join(PUBLIC_DIR, file));
  }
}

async function main() {
  const optional = process.argv.includes("--optional");
  syncCommittedFonts();
  try {
    for (const font of FONTS) await fetchFont(font);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!optional) throw err;
    console.warn(
      `[fetch-caption-fonts] skipped (${message}); CJK captions won't render until it's fetched.`
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
