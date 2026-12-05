/**
 * The files the app serves straight from the repo's `assets/` (the AAF and
 * Blender timeline scaffolds, the caption fonts), copied to `public/vendor/`.
 * They change with the code, so they're copied before every dev server,
 * build and export, not only on install: a stale scaffold makes the writers
 * that patch it refuse it ("Unexpected AAF scaffold").
 * Run: bun scripts/sync-assets.mjs (also part of copy-assets.mjs).
 */
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Copy `src` (a file or a folder) to `dst`, replacing what's there. The old
 * one goes first: Bun 1.4's cpSync and copyFileSync on btrfs (a reflink)
 * don't truncate a longer file, so a scaffold that shrank kept the old
 * one's tail.
 */
export function replaceFile(src, dst) {
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, { recursive: true });
}

/** Copy the repo's own assets under `root` into its `public/vendor`. */
export function syncRepoAssets(root) {
  // Metadata-only AAF scaffold for Pro Tools / Logic timeline export.
  const aafSrc = join(root, "assets/aaf");
  const aafDst = join(root, "public/vendor/aaf");
  mkdirSync(aafDst, { recursive: true });
  for (const f of readdirSync(aafSrc)) replaceFile(join(aafSrc, f), join(aafDst, f));

  // Video Editing .blend scaffold for Blender timeline export.
  const blendDst = join(root, "public/vendor/blend");
  mkdirSync(blendDst, { recursive: true });
  replaceFile(join(root, "assets/blend/scaffold.blend"), join(blendDst, "scaffold.blend"));

  // OFL fonts for burned-in captions: written into ffmpeg.wasm's FS on export
  // and loaded by the preview overlay (lib/captionStyle.ts). Licenses go along.
  const fontsSrc = join(root, "assets/caption-fonts");
  const fontsDst = join(root, "public/vendor/caption-fonts");
  mkdirSync(fontsDst, { recursive: true });
  for (const f of readdirSync(fontsSrc)) {
    if (/\.(ttf|ttc|txt)$/.test(f)) replaceFile(join(fontsSrc, f), join(fontsDst, f));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  syncRepoAssets(join(dirname(fileURLToPath(import.meta.url)), ".."));
}
