/**
 * Registers the caption fonts with the browser, for the live preview and the
 * style pickers. Built from the same tables as the export (lib/captionStyle.ts,
 * lib/captionFonts.ts), so the families the preview's CSS names are exactly
 * the files libass draws with.
 *
 * Each downloaded fallback carries a unicode-range of only what the styled
 * fonts lack, so the browser fetches it (Noto Sans CJK is 20 MB) only once a
 * caption has text in that script.
 */
import { FALLBACK_FONTS, fallbackUnicodeRange, type DownloadedKey } from "./captionFonts";
import { CAPTION_FONT_IDS, CAPTION_FONT_URL_BASE, CAPTION_FONTS } from "./captionStyle";

let registered = false;
let loading: Promise<void> | null = null;

/**
 * Register the fonts and fetch the four styled ones, resolving once each has
 * loaded or failed — so a picker can show its samples in their real faces
 * rather than flashing a stand-in first.
 */
export function loadCaptionFonts(): Promise<void> {
  registerCaptionFontFaces();
  if (!loading) {
    loading =
      typeof document === "undefined" || !document.fonts
        ? Promise.resolve()
        : Promise.allSettled(
            CAPTION_FONT_IDS.map((id) => {
              const font = CAPTION_FONTS[id];
              return document.fonts.load(`${font.weight} 16px "${font.cssFamily}"`);
            })
          ).then(() => undefined);
  }
  return loading;
}

export function registerCaptionFontFaces(): void {
  if (registered || typeof document === "undefined" || typeof FontFace === "undefined") return;
  registered = true;
  const add = (family: string, file: string, weight: number, extra: FontFaceDescriptors = {}) => {
    document.fonts.add(
      new FontFace(family, `url("${CAPTION_FONT_URL_BASE}/${file}")`, {
        weight: String(weight),
        ...extra,
      })
    );
  };
  for (const id of CAPTION_FONT_IDS) {
    const font = CAPTION_FONTS[id];
    add(font.cssFamily, font.file, font.weight, { display: "block" });
  }
  for (const font of FALLBACK_FONTS) {
    if (!font.downloaded) continue;
    add(font.cssFamily, font.file, font.weight, {
      display: "swap",
      unicodeRange: fallbackUnicodeRange(font.key as DownloadedKey),
    });
  }
}
