"use client";

import { useMemo } from "react";
import { TriangleAlert } from "lucide-react";
import { captionFallbacksUsed, unsupportedCaptionChars } from "@/lib/captionTrack";
import { useEditorStore } from "@/lib/store";
import { useUnavailableCaptionFonts } from "@/hooks/useUnavailableCaptionFonts";
import { useI18n } from "../I18nProvider";

/** How many of the offending characters to name. */
const SHOWN = 8;

/**
 * Says when the transcript has characters no caption font can draw — a
 * script none of the fallbacks covers (Tibetan, Mongolian, emoji, …), or one
 * whose fallback this build couldn't download — so the boxes they'd burn in
 * as aren't a surprise. Renders nothing otherwise.
 */
export default function CaptionGlyphWarning({ className = "" }: { className?: string }) {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const style = useEditorStore((s) => s.captions.style);
  // Ask only about the fallback fonts this text needs.
  const needed = useMemo(() => captionFallbacksUsed(words, style), [words, style]);
  const unavailable = useUnavailableCaptionFonts(needed);
  const missing = useMemo(
    () => unsupportedCaptionChars(words, style, { unavailable }),
    [words, style, unavailable]
  );
  if (missing.length === 0) return null;
  // Each character isolated, so right-to-left letters keep the listed order.
  const chars = missing.slice(0, SHOWN).map((c) => `\u2068${c}\u2069`).join(" ") +
    (missing.length > SHOWN ? " …" : "");
  return (
    <p
      role="note"
      className={`flex items-start gap-1.5 text-[11px] leading-4 text-amber-700 dark:text-amber-400 ${className}`}
    >
      <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0" />
      <span>{t("captions.unsupportedChars", { chars })}</span>
    </p>
  );
}
