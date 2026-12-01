"use client";

import { useEffect, useState } from "react";
import { fallbackFont, type FallbackKey } from "@/lib/captionFonts";
import { CAPTION_FONT_URL_BASE } from "@/lib/captionStyle";

const probes = new Map<string, Promise<boolean>>();

/** Whether a downloaded fallback font is served (it's fetched at build time). Checked once. */
function probe(file: string): Promise<boolean> {
  let p = probes.get(file);
  if (!p) {
    p = fetch(`${CAPTION_FONT_URL_BASE}/${file}`, { method: "HEAD" }).then(
      (res) => res.ok,
      () => false
    );
    probes.set(file, p);
  }
  return p;
}

/**
 * Which of the `needed` downloaded fallback fonts this build is missing, for
 * warnings about text that will burn in as boxes. Assumes they're all there
 * until checked, so a normal build never flashes a warning.
 */
export function useUnavailableCaptionFonts(needed: readonly FallbackKey[]): ReadonlySet<FallbackKey> {
  const [missing, setMissing] = useState<ReadonlySet<FallbackKey>>(() => new Set());
  const key = needed.join(",");
  useEffect(() => {
    const keys = key ? (key.split(",") as FallbackKey[]) : [];
    const downloaded = keys.filter((k) => fallbackFont(k).downloaded);
    if (downloaded.length === 0) return;
    let live = true;
    void Promise.all(downloaded.map((k) => probe(fallbackFont(k).file))).then((ok) => {
      if (live) setMissing(new Set(downloaded.filter((_, i) => !ok[i])));
    });
    return () => {
      live = false;
    };
  }, [key]);
  return missing;
}
