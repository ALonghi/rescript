"use client";

import { useMemo } from "react";
import { selectLeveling } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import { useAudioPanel } from "@/hooks/useAudioPanel";
import { levelMarks, volumeMarks, type LevelStep, type VolumeMarks } from "@/components/audio/wordMarks";

const NO_LEVEL: ReadonlyMap<number, LevelStep> = new Map();

/**
 * The audio marks on transcript words (components/audio/wordMarks.ts): the
 * volume set on selections, always, and — while the audio panel is open —
 * how much leveling lifts or lowers each word. Leveling is recomputed as the
 * strength slider moves; each word only re-renders when its own step changes.
 */
export function useAudioTranscriptMarks(): VolumeMarks & { level: ReadonlyMap<number, LevelStep> } {
  const words = useEditorStore((s) => s.words);
  const regions = useEditorStore((s) => s.volumeRegions);
  const leveling = useEditorStore(selectLeveling);
  const panelOpen = useAudioPanel((s) => s.open);
  const volume = useMemo(() => volumeMarks(words, regions), [words, regions]);
  const level = useMemo(
    () => (panelOpen && leveling ? levelMarks(words, leveling, volume.volume) : NO_LEVEL),
    [panelOpen, leveling, words, volume]
  );
  return useMemo(() => ({ ...volume, level }), [volume, level]);
}
