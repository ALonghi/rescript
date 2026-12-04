"use client";

/**
 * The files a wasm export puts into ffmpeg's in-memory filesystem besides
 * the media and the audio envelopes: the caption script, timed by the
 * export's frames (lib/captionFrames.ts), with the fonts it needs, and the
 * chapters (lib/chapters.ts) — and taking them out again afterwards.
 */
import type { FFmpeg } from "@ffmpeg/ffmpeg";
import { captionFontFiles, type CaptionBurnIn } from "./captionAss";
import { FALLBACK_FONTS, type FallbackKey } from "./captionFonts";
import { captionScript } from "./captionFrames";
import { CAPTION_FONT_URL_BASE } from "./captionStyle";
import { ffmetadata, type Chapter } from "./chapters";
import { exportGrid, type CaptionFiles, type HeldRange, type VideoExportOptions } from "./exportArgs";

const CAPTION_ASS_PATH = "/captions.ass";
const CAPTION_FONTS_DIR = "/caption-fonts";
const CHAPTERS_PATH = "/chapters.ffmeta";
const captionFontBytes = new Map<string, Promise<Uint8Array>>();

/** A bundled caption font's bytes, fetched once per session (same origin, offline). */
function loadCaptionFont(file: string): Promise<Uint8Array> {
  let bytes = captionFontBytes.get(file);
  if (!bytes) {
    bytes = fetch(`${CAPTION_FONT_URL_BASE}/${file}`).then(async (res) => {
      if (!res.ok) throw new Error(`caption font ${file}: HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    });
    bytes.catch(() => captionFontBytes.delete(file));
    captionFontBytes.set(file, bytes);
  }
  return bytes;
}

/**
 * Put the caption script for an export of `ranges` with `options`
 * (lib/captionFrames.ts) and its fonts into MEMFS for the `ass` filter. The
 * wasm core has no fontconfig, so libass only knows the fonts in `fontsdir`
 * — the style's, plus the fallbacks (Inter, Noto Sans CJK) its text needs,
 * which the 20 MB CJK font only is when the captions have CJK in them.
 */
export async function writeCaptionFiles(
  ffmpeg: FFmpeg,
  captions: CaptionBurnIn,
  ranges: readonly HeldRange[],
  options: VideoExportOptions
): Promise<{ files: CaptionFiles; paths: string[] }> {
  // The Noto fallbacks are fetched at build time; a dev build missing one
  // draws its script as boxes (the caption panel warns) instead of failing
  // the export. Only captions that need a fallback download it at all.
  const unavailable = new Set<FallbackKey>();
  for (const font of FALLBACK_FONTS) {
    if (!font.downloaded || !captionFontFiles(captions).includes(font.file)) continue;
    await loadCaptionFont(font.file).catch((err) => {
      console.warn(`Caption font ${font.file} unavailable; its script will render as boxes.`, err);
      unavailable.add(font.key);
    });
  }
  const files = captionFontFiles(captions, { unavailable });
  const fonts = await Promise.all(files.map(loadCaptionFont));
  try {
    await ffmpeg.createDir(CAPTION_FONTS_DIR);
  } catch {
    // Left over from an earlier export.
  }
  for (let i = 0; i < files.length; i++) {
    // writeFile transfers the buffer to the worker; send a copy so the cache keeps its own.
    await ffmpeg.writeFile(`${CAPTION_FONTS_DIR}/${files[i]}`, fonts[i].slice());
  }
  const script = captionScript(captions, ranges, exportGrid(ranges, options), { unavailable });
  await ffmpeg.writeFile(CAPTION_ASS_PATH, new TextEncoder().encode(script));
  return {
    files: { assPath: CAPTION_ASS_PATH, fontsDir: CAPTION_FONTS_DIR, displaySize: captions.track.frame },
    paths: [CAPTION_ASS_PATH, ...files.map((f) => `${CAPTION_FONTS_DIR}/${f}`)],
  };
}

/** The edit's chapters into MEMFS; resolves the path, or null for none. */
export async function writeChapters(ffmpeg: FFmpeg, chapters: readonly Chapter[] | undefined, editedDuration: number): Promise<string | null> {
  if (!chapters || chapters.length === 0) return null;
  await ffmpeg.writeFile(CHAPTERS_PATH, new TextEncoder().encode(ffmetadata(chapters, editedDuration)));
  return CHAPTERS_PATH;
}

export async function removeFiles(ffmpeg: FFmpeg, paths: string[]): Promise<void> {
  for (const path of paths) {
    try {
      await ffmpeg.deleteFile(path);
    } catch {
      // Never written (or the core was torn down by the watchdog).
    }
  }
}
