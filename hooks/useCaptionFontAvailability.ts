"use client";

import { useEffect, useState } from "react";
import { CJK_FONT, type FallbackFonts } from "@/lib/captionFonts";
import { CAPTION_FONT_URL_BASE } from "@/lib/captionStyle";

let cjkProbe: Promise<boolean> | null = null;

/** Whether the CJK fallback font is served (it's fetched at build time). Checked once. */
function probeCjk(): Promise<boolean> {
  cjkProbe ??= fetch(`${CAPTION_FONT_URL_BASE}/${CJK_FONT.file}`, { method: "HEAD" }).then(
    (res) => res.ok,
    () => false
  );
  return cjkProbe;
}

/**
 * Which optional caption fonts this build actually has, for warnings about
 * text that will burn in as boxes. Assumes they're there until checked, so
 * a normal build never flashes a warning.
 */
export function useCaptionFontAvailability(enabled: boolean): FallbackFonts {
  const [cjk, setCjk] = useState(true);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void probeCjk().then((ok) => {
      if (live) setCjk(ok);
    });
    return () => {
      live = false;
    };
  }, [enabled]);
  return { cjk };
}
