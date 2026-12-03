"use client";

import { ArrowDown, ArrowUp, Asterisk, VolumeX } from "lucide-react";
import type { Translate } from "@/lib/i18n";
import { gainText, type VolumeKind, type VolumeLevel } from "../audioMarks";

/**
 * Each kind of change has its own shape, so none relies on colour alone:
 * louder points up, quieter points down, muted is the crossed-out speaker,
 * and a bleep (muted, with a tone) the asterisk of its button.
 */
export function KindIcon({
  kind,
  bleep = false,
  size = 12,
  className,
}: {
  kind: VolumeKind;
  bleep?: boolean;
  size?: number;
  className?: string;
}) {
  const Icon = kind === "louder" ? ArrowUp : kind === "quieter" ? ArrowDown : bleep ? Asterisk : VolumeX;
  return <Icon size={size} strokeWidth={kind === "muted" ? 2 : 2.5} aria-hidden className={className} />;
}

/** A level as a change shows it: "+6 dB", "Muted", "Bleeped", or "Original" at 0 dB. */
export function levelText(level: VolumeLevel, t: Translate): string {
  if (level.muted) return t(level.bleep ? "audio.bleeped" : "audio.timeline.mutedLabel");
  return Math.round(level.gainDb) === 0 ? t("audio.timeline.original") : gainText(level.gainDb);
}
