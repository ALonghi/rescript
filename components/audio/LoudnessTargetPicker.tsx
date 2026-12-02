"use client";

import { LOUDNESS_TARGET_IDS, LOUDNESS_TARGETS, type LoudnessTargetId } from "@/lib/audio/settings";
import type { MessageKey } from "@/lib/i18n";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { Segmented } from "../captions/controls";
import { formatLufs } from "./audioModel";

const NAME: Record<LoudnessTargetId, MessageKey> = {
  off: "audio.target.off",
  podcast: "audio.target.podcast",
  streaming: "audio.target.streaming",
  broadcast: "audio.target.broadcast",
};

const DESCRIPTION: Record<LoudnessTargetId, MessageKey> = {
  off: "audio.target.offTitle",
  podcast: "audio.target.podcastTitle",
  streaming: "audio.target.streamingTitle",
  broadcast: "audio.target.broadcastTitle",
};

/**
 * The export's loudness target as one segmented choice — Off, Podcast
 * (−16), Streaming (−14), Broadcast (−23) — each option naming its level,
 * with what it's for in its tooltip. A setting: saved with the project,
 * applied on export, shared by the audio panel and the Export dialog.
 */
export default function LoudnessTargetPicker({
  labelledBy,
  optionClassName = "",
}: {
  labelledBy: string;
  /** Extra option classes, to match the surface it sits on. */
  optionClassName?: string;
}) {
  const { t } = useI18n();
  const target = useEditorStore((s) => s.audioSettings.loudnessTarget);
  const setTarget = useEditorStore((s) => s.setLoudnessTarget);
  return (
    <Segmented
      labelledBy={labelledBy}
      value={target}
      onChange={setTarget}
      optionClassName={`min-h-10 flex-col gap-0! py-1 leading-tight ${optionClassName}`}
      options={LOUDNESS_TARGET_IDS.map((id) => ({
        value: id,
        title: t(DESCRIPTION[id]),
        label: (
          <>
            <span className="max-w-full truncate">{t(NAME[id])}</span>
            <span className="text-[10px] font-normal tabular-nums opacity-70">
              {id === "off" ? t("audio.target.offHint") : formatLufs(LOUDNESS_TARGETS[id])}
            </span>
          </>
        ),
      }))}
    />
  );
}
