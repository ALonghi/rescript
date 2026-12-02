"use client";

import { useEffect, useState } from "react";
import { loadCaptionFonts, registerCaptionFontFaces } from "@/lib/captionFontFaces";

/** Make the caption font families available to CSS (once per page). */
export function useCaptionFontFaces(): void {
  useEffect(registerCaptionFontFaces, []);
}

let fontsSettled = false;

/**
 * Whether the styled caption fonts have finished loading (or failed to), for
 * fading samples in once they can be drawn in their own faces. They're only
 * fetched once `active` (a panel that stays mounted while closed shouldn't
 * download them for a project that never shows captions).
 */
export function useCaptionFontsReady(active: boolean): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!active || fontsSettled) return;
    let live = true;
    void loadCaptionFonts().then(() => {
      fontsSettled = true;
      if (live) setReady(true);
    });
    return () => {
      live = false;
    };
  }, [active]);
  return ready || fontsSettled;
}
