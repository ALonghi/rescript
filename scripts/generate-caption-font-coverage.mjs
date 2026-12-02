#!/usr/bin/env node
/**
 * Regenerate lib/captionFontCoverage.ts from the font files: which code points
 * each caption font can draw (cmap), its vertical metrics (head / hhea / OS/2)
 * and, for the downloaded fallbacks, the CSS unicode-range that keeps a
 * browser from fetching one until text needs it.
 *
 * Captions route every character to the first font in the fallback chain that
 * has it (lib/captionFonts.ts), the same decision a browser makes from the
 * same cmap — which is what keeps the preview and the burned-in export using
 * the same font for each character. Run after adding or replacing a font:
 *
 *   bun scripts/fetch-caption-fonts.mjs
 *   bun scripts/generate-caption-font-coverage.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FONTS as FETCHED } from "./fetch-caption-fonts.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FONT_DIR = join(root, "assets", "caption-fonts");
export const COVERAGE_PATH = join(root, "lib", "captionFontCoverage.ts");

/** The styled fonts (in git). */
const STYLED = {
  inter: "Inter-Bold.ttf",
  montserrat: "Montserrat-ExtraBold.ttf",
  anton: "Anton-Regular.ttf",
  "dm-serif": "DMSerifDisplay-Regular.ttf",
};

/**
 * Coverage key → file (a collection's first face; its faces share a cmap):
 * the styled fonts, then each downloaded fallback, keyed `cjk` or by script
 * (`NotoSansArabic-Bold.ttf` → `arabic`).
 */
export const FONTS = {
  ...STYLED,
  ...Object.fromEntries(
    FETCHED.map(({ file }) => [
      file === "NotoSansCJK-Bold.ttc" ? "cjk" : file.slice("NotoSans".length, -"-Bold.ttf".length).toLowerCase(),
      file,
    ])
  ),
};

/** Offset of the first font in a file (a TrueType / OpenType collection's first face). */
function fontOffset(dv) {
  const tag = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  return tag === "ttcf" ? dv.getUint32(12) : 0;
}

/** Vertical metrics, in font units. */
export function metrics(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const base = fontOffset(dv);
  const tables = {};
  for (let i = 0; i < dv.getUint16(base + 4); i++) {
    const rec = base + 12 + i * 16;
    const tag = String.fromCharCode(...[0, 1, 2, 3].map((k) => dv.getUint8(rec + k)));
    tables[tag] = dv.getUint32(rec + 8);
  }
  const os2 = tables["OS/2"];
  return {
    upem: dv.getUint16(tables.head + 18),
    winAscent: dv.getUint16(os2 + 74),
    winDescent: dv.getUint16(os2 + 76),
    hheaAscent: dv.getInt16(tables.hhea + 4),
    hheaDescent: -dv.getInt16(tables.hhea + 6),
  };
}

/** Code points the font maps to a glyph, from its best Unicode cmap subtable. */
export function codePoints(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const base = fontOffset(dv);
  const numTables = dv.getUint16(base + 4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = base + 12 + i * 16;
    const tag = String.fromCharCode(...[0, 1, 2, 3].map((k) => dv.getUint8(rec + k)));
    if (tag === "cmap") cmap = dv.getUint32(rec + 8);
  }
  if (cmap < 0) throw new Error("no cmap");
  // Prefer the full-repertoire subtable (format 12), else the BMP one (format 4).
  const subtables = [];
  for (let i = 0; i < dv.getUint16(cmap + 2); i++) {
    const rec = cmap + 4 + i * 8;
    const platform = dv.getUint16(rec);
    const encoding = dv.getUint16(rec + 2);
    const offset = cmap + dv.getUint32(rec + 4);
    if (platform === 3 || platform === 0) {
      subtables.push({ format: dv.getUint16(offset), offset, encoding });
    }
  }
  const sub = subtables.find((s) => s.format === 12) ?? subtables.find((s) => s.format === 4);
  if (!sub) throw new Error("no Unicode cmap subtable");
  const points = new Set();
  if (sub.format === 12) {
    const groups = dv.getUint32(sub.offset + 12);
    for (let g = 0; g < groups; g++) {
      const rec = sub.offset + 16 + g * 12;
      const start = dv.getUint32(rec);
      const end = dv.getUint32(rec + 4);
      const glyph = dv.getUint32(rec + 8);
      for (let c = start; c <= end; c++) if (glyph + (c - start) !== 0) points.add(c);
    }
  } else {
    const segX2 = dv.getUint16(sub.offset + 6);
    const ends = sub.offset + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const rangeOffsets = deltas + segX2;
    for (let s = 0; s < segX2 / 2; s++) {
      const end = dv.getUint16(ends + 2 * s);
      const start = dv.getUint16(starts + 2 * s);
      const delta = dv.getInt16(deltas + 2 * s);
      const ro = dv.getUint16(rangeOffsets + 2 * s);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        const glyph = ro === 0
          ? (c + delta) & 0xffff
          : (() => {
              const g = dv.getUint16(rangeOffsets + 2 * s + ro + 2 * (c - start));
              return g === 0 ? 0 : (g + delta) & 0xffff;
            })();
        if (glyph !== 0) points.add(c);
      }
    }
  }
  return points;
}

/** Sorted code points → "start-end,start,…" in base 36. */
function encodeRanges(points) {
  const sorted = [...points].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(i === j ? sorted[i].toString(36) : `${sorted[i].toString(36)}-${sorted[j].toString(36)}`);
    i = j + 1;
  }
  return out.join(",");
}

/** Sorted code points → CSS `unicode-range` ("U+600-6FF, U+750-77F"). */
function cssRanges(points) {
  const sorted = [...points].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    const hex = (n) => n.toString(16).toUpperCase();
    out.push(i === j ? `U+${hex(sorted[i])}` : `U+${hex(sorted[i])}-${hex(sorted[j])}`);
    i = j + 1;
  }
  return out.join(", ");
}

/** The source of lib/captionFontCoverage.ts for the fonts on disk now. */
export function coverageSource({ log = () => {} } = {}) {
  const points = {};
  const fontMetrics = {};
  for (const [key, file] of Object.entries(FONTS)) {
    const buf = readFileSync(join(FONT_DIR, file));
    points[key] = codePoints(buf);
    fontMetrics[key] = metrics(buf);
    log(`${key}: ${points[key].size} code points`);
  }
  // A fallback only downloads for what the styled fonts can't draw.
  const styled = new Set(Object.keys(STYLED).flatMap((k) => [...points[k]]));
  const lines = [
    "// Generated by scripts/generate-caption-font-coverage.mjs from the files in",
    "// assets/caption-fonts/ — do not edit. Per font: the code points it can draw",
    "// (base-36 `start-end` ranges, decoded by lib/captionFonts.ts), its vertical",
    "// metrics, and for the downloaded fallbacks a CSS unicode-range.",
    "",
    "export const CAPTION_FONT_COVERAGE = {",
  ];
  for (const key of Object.keys(FONTS)) {
    lines.push(`  ${JSON.stringify(key)}:`, `    ${JSON.stringify(encodeRanges(points[key]))},`);
  }
  lines.push("} as const;", "", "export const CAPTION_FONT_METRICS = {");
  for (const key of Object.keys(FONTS)) {
    const m = fontMetrics[key];
    lines.push(
      `  ${JSON.stringify(key)}: { upem: ${m.upem}, winAscent: ${m.winAscent}, winDescent: ${m.winDescent}, ` +
        `hheaAscent: ${m.hheaAscent}, hheaDescent: ${m.hheaDescent} },`
    );
  }
  lines.push("} as const;", "", "export const CAPTION_FONT_UNICODE_RANGE = {");
  for (const key of Object.keys(FONTS)) {
    if (key in STYLED) continue;
    const own = new Set([...points[key]].filter((c) => !styled.has(c)));
    lines.push(`  ${JSON.stringify(key)}:`, `    ${JSON.stringify(cssRanges(own))},`);
  }
  lines.push("} as const;", "");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(COVERAGE_PATH, coverageSource({ log: console.log }));
  console.log("wrote lib/captionFontCoverage.ts");
}
