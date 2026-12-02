"use client";

import { Play, Square } from "lucide-react";
import { selectAudioCheck, selectOneSided, selectPauseNoise } from "@/lib/audio/cleanupDerived";
import { selectKeepRanges } from "@/lib/audio/derived";
import { useEditorStore } from "@/lib/store";
import type { TimeRange } from "@/lib/types";
import { useAudition } from "@/hooks/useAudition";
import { useI18n } from "../I18nProvider";
import { FOCUS_RING } from "../captions/controls";
import { clockTime } from "./audioModel";
import { noiseView } from "./cleanupModel";
import ToolSection, { StrengthRow } from "./ToolSection";

/**
 * The clean-up tools, in the order they process the recording: centring
 * (offered only for a recording with the voice on one side), noise
 * reduction and voice clarity. Noise reduction switched on where the audio
 * check heard noise starts at the strength the check suggests, and says
 * which pause it learned from, a press away from being heard; where the
 * pauses are digital silence there's nothing to remove, so it says so
 * instead of offering a switch.
 */
export default function CleanupTools() {
  const { t } = useI18n();
  const cleanup = useEditorStore((s) => s.audioSettings.cleanup);
  const oneSided = useEditorStore(selectOneSided);
  const noise = useEditorStore(selectPauseNoise);
  const keep = useEditorStore(selectKeepRanges);
  const noiseFix = useEditorStore((s) => selectAudioCheck(s).find((item) => item.id === "noise")?.fix ?? null);
  const setCentre = useEditorStore((s) => s.setCentre);
  const setDenoise = useEditorStore((s) => s.setDenoise);
  const setClarity = useEditorStore((s) => s.setClarity);
  const applyAudioFix = useEditorStore((s) => s.applyAudioFix);
  const view = noiseView(noise, keep);
  const denoise = cleanup.denoise;

  const switchDenoise = (on: boolean) => {
    if (on && noiseFix) applyAudioFix(noiseFix);
    else setDenoise({ enabled: on });
  };

  return (
    <>
      {oneSided && (
        <ToolSection
          title={t("audio.centre.title")}
          detail={t(oneSided.live === 0 ? "audio.centre.left" : "audio.centre.right")}
          checked={cleanup.centre}
          onChange={setCentre}
        />
      )}
      <ToolSection
        title={t("audio.noise.title")}
        detail={
          view.kind === "silent" ? (
            t("audio.noise.silent")
          ) : view.kind === "learned" && denoise.enabled ? (
            <LearnedFrom at={view.at} listen={view.listen} />
          ) : (
            t("audio.noise.help")
          )
        }
        checked={denoise.enabled}
        onChange={switchDenoise}
        // Already on (an older project, say): it can still be switched off.
        toggle={view.kind !== "silent" || denoise.enabled}
      >
        {view.kind !== "silent" && (
          <StrengthRow
            tool={t("audio.noise.title")}
            amount={denoise.amount}
            onChange={(amount) => setDenoise({ amount })}
          />
        )}
      </ToolSection>
      <ToolSection
        title={t("audio.clarity.title")}
        detail={t("audio.clarity.help")}
        checked={cleanup.clarity.enabled}
        onChange={(enabled) => setClarity({ enabled })}
      >
        <StrengthRow
          tool={t("audio.clarity.title")}
          amount={cleanup.clarity.amount}
          onChange={(amount) => setClarity({ amount })}
        />
      </ToolSection>
    </>
  );
}

/** Stands in for the time while the sentence is split around its button. */
const TIME = "{time}";

/** "Learned from the pause at ▶ 0:07": the time plays that pause (with the tool on, as cleaned). */
function LearnedFrom({ at, listen }: { at: number; listen: TimeRange | null }) {
  const { t } = useI18n();
  const { playing, toggle } = useAudition("noise-sample");
  const time = clockTime(at);
  if (!listen) return <>{t("audio.noise.learnedFrom", { time })}</>;
  const [before, after = ""] = t("audio.noise.learnedFrom", { time: TIME }).split(TIME);
  return (
    <>
      {before}
      <button
        type="button"
        aria-pressed={playing}
        aria-label={`${t(playing ? "audio.stop" : "audio.listen")} ${time}`}
        onClick={() => toggle(listen.start, listen.end)}
        className={`relative inline-flex h-[18px] cursor-pointer items-center gap-1 rounded-full px-1.5 align-[-3px] text-[11px] font-medium tabular-nums transition-[background-color,color,scale] duration-150 ease-out after:absolute after:-inset-x-1 after:-inset-y-2 motion-safe:active:scale-[0.97] ${FOCUS_RING} ${
          playing
            ? "bg-indigo-600 text-white dark:bg-indigo-500"
            : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 hover:text-zinc-900 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 dark:hover:text-zinc-50"
        }`}
      >
        {playing ? <Square size={7} fill="currentColor" aria-hidden /> : <Play size={8} fill="currentColor" aria-hidden />}
        {time}
      </button>
      {after}
    </>
  );
}
