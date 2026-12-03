"use client";

import { useEditorStore } from "@/lib/store";
import { useIsDark } from "@/hooks/useIsDark";
import { useI18n } from "../../I18nProvider";
import { columnBars, WAVE_COLORS, type WaveLayer } from "../heardWaveform";

type Swatch = "louder" | "quieter" | "muted" | "leveled";

/** The recording in a swatch: a stretch of waveform, one column height per 2 px (of 18). */
const RECORDED = [4, 7, 10, 12, 9, 6, 8, 11, 13, 10, 7, 5, 8, 6];
/** What you'd hear of each column. */
const HEARD: Record<Swatch, (h: number) => number> = {
  louder: (h) => Math.min(17, h * 1.35),
  quieter: (h) => h * 0.5,
  muted: () => 0,
  leveled: (h) => h + (9 - h) * 0.7,
};

/** How a kind of change looks on the track: drawn by the track's own rule, in its colours. */
function WaveSwatch({ swatch, dark }: { swatch: Swatch; dark: boolean }) {
  const colors = WAVE_COLORS[dark ? "dark" : "light"];
  const bars: Array<{ x: number; layer: WaveLayer; h: number }> = [];
  RECORDED.forEach((recorded, i) =>
    columnBars(recorded, HEARD[swatch](recorded), (layer, h) => bars.push({ x: i * 2, layer, h: Math.max(1, h) }))
  );
  return (
    <svg width="28" height="18" viewBox="0 0 28 18" aria-hidden className="shrink-0">
      {bars.map((bar, i) => (
        <rect key={i} x={bar.x} y={9 - bar.h / 2} width="2" height={bar.h} fill={colors[bar.layer]} />
      ))}
    </svg>
  );
}

/**
 * What the waveform shows, for the toolbar control's panel: it's drawn as
 * you'll hear it, so a louder change grows with a deeper edge, a quieter or
 * muted one sits inside the grey outline of the recording, and voice
 * leveling (while it's on) evens the waveform out.
 */
export default function AudioLegend() {
  const { t } = useI18n();
  const dark = useIsDark();
  const leveling = useEditorStore((s) => s.audioSettings.leveling.enabled);
  const rows: Array<{ swatch: Swatch; text: string }> = [
    { swatch: "louder", text: t("audio.timeline.heardLouder") },
    { swatch: "quieter", text: t("audio.timeline.heardQuieter") },
    { swatch: "muted", text: t("audio.timeline.heardMuted") },
    ...(leveling ? [{ swatch: "leveled" as const, text: t("audio.timeline.heardLeveled") }] : []),
  ];
  return (
    <>
      <p className="text-[11.5px] leading-4 text-zinc-500 dark:text-zinc-400">{t("audio.timeline.heardHelp")}</p>
      <ul className="mt-2 space-y-1.5">
        {rows.map((row) => (
          <li key={row.swatch} className="flex items-center gap-2.5 text-[12px] leading-4 text-zinc-700 dark:text-zinc-200">
            <WaveSwatch swatch={row.swatch} dark={dark} />
            {row.text}
          </li>
        ))}
      </ul>
    </>
  );
}
