#!/usr/bin/env node
/**
 * Download the CJK fallback font burned-in captions use for Chinese, Japanese
 * and Korean text (`CJK_FONT` in lib/captionFonts.ts).
 *
 * The four Latin caption fonts are small and live in git
 * (assets/caption-fonts/). Noto Sans CJK Bold is 20 MB — three times the
 * whole repository — so, like the native ffmpeg (scripts/fetch-ffmpeg.mjs),
 * it is fetched at a pinned commit, verified against its SHA-256, and kept out
 * of git (.gitignore). It is written next to the other fonts, so everything
 * that ships them picks it up unchanged: copy-assets (the web build),
 * electron-builder's extraResources (the desktop app) and the dev native
 * engine.
 *
 *   bun scripts/fetch-caption-fonts.mjs             # fetch, fail if it can't
 *   bun scripts/fetch-caption-fonts.mjs --optional  # dev: warn and go on offline
 *
 * Re-running is cheap: a file whose hash already matches is left alone. The
 * app works without it: exports draw CJK characters as boxes, and the caption
 * panel and Export dialog warn about them.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** notofonts/noto-cjk at Sans2.004 + fixes (2024-09-19). */
export const NOTO_CJK_COMMIT = "f8d157532fbfaeda587e826d4cd5b21a49186f7c";

export const FONTS = [
  {
    file: "NotoSansCJK-Bold.ttc",
    url: `https://github.com/notofonts/noto-cjk/raw/${NOTO_CJK_COMMIT}/Sans/OTC/NotoSansCJK-Bold.ttc`,
    sha256: "faa5f3656a78b2e2d450d27fe8382c778bc2b6bb5ea29c986664a6a435056ceb",
  },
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
  copyFileSync(dst, join(PUBLIC_DIR, file));
}

async function main() {
  const optional = process.argv.includes("--optional");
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
