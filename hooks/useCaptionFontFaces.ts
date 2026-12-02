"use client";

import { useEffect } from "react";
import { registerCaptionFontFaces } from "@/lib/captionFontFaces";

/** Make the caption font families available to CSS (once per page). */
export function useCaptionFontFaces(): void {
  useEffect(registerCaptionFontFaces, []);
}
