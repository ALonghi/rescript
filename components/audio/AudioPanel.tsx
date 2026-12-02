"use client";

import { useId } from "react";
import { useI18n } from "../I18nProvider";
import AudioLead from "./AudioLead";
import LevelingSection from "./LevelingSection";
import LoudnessMeter from "./LoudnessMeter";
import LoudnessTargetPicker from "./LoudnessTargetPicker";
import VolumeChanges from "./VolumeChanges";

/**
 * The audio panel's content, most useful first: what the recording needs
 * (one press to fix), how loud the edit is and will export, then the tools
 * themselves — voice leveling with what it changes, the export loudness
 * target, and the volume set on selections.
 */
export default function AudioPanel({ titleId }: { titleId: string }) {
  const { t } = useI18n();
  const targetLabelId = useId();
  return (
    <>
      <div className="flex h-12 items-center gap-3 pr-3.5 pl-4">
        <h2 id={titleId} className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">
          {t("audio.title")}
        </h2>
      </div>

      <div className="space-y-4 px-3 pb-3">
        <AudioLead />
        <LoudnessMeter className="px-1" />
      </div>

      <div className="divide-y divide-zinc-100 border-t border-zinc-100 px-4 dark:divide-zinc-800 dark:border-zinc-800">
        <LevelingSection />
        <section aria-labelledby={targetLabelId} className="py-3">
          <h3 id={targetLabelId} className="mb-2 text-[13px] font-medium text-zinc-900 dark:text-zinc-50">
            {t("audio.target.title")}
          </h3>
          <LoudnessTargetPicker labelledBy={targetLabelId} />
        </section>
        <VolumeChanges />
      </div>
    </>
  );
}
