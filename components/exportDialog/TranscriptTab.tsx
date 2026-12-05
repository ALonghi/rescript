"use client";

import { useCallback, useState, type ReactNode } from "react";
import { Download } from "lucide-react";
import { selectCuts, selectPlacedInsertions, selectRates } from "@/lib/editPlan";
import { en } from "@/lib/i18n/messages/en";
import { downloadTranscript, type TranscriptFormat } from "@/lib/serializeTranscript";
import { speakersFromWords } from "@/lib/speakers";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import OptionGroup from "./OptionGroup";
import { DOC_FORMATS, SUBTITLE_FORMATS, TEXT_FORMATS } from "./options";

const CHECK_ROW =
  "flex cursor-pointer items-center gap-2.5 rounded-lg bg-zinc-50 px-3 py-2.5 text-sm text-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-200";
const CHECKBOX =
  "h-3.5 w-3.5 rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 dark:border-zinc-600 dark:bg-zinc-900";

/**
 * The Export dialog's transcript tab: the format, the toggles that format
 * takes (timestamps on documents, short cues on subtitles, speaker labels
 * on all but JSON), and the download — of the edit as it plays, its pauses,
 * copies and speed included.
 */
export default function TranscriptTab({
  baseName,
  hasWords,
  errorLine,
  onError,
}: {
  baseName: string;
  hasWords: boolean;
  /** The dialog's error line, shown above the download. */
  errorLine: ReactNode;
  /** Set (or with null, clear) the dialog's error. */
  onError: (message: string | null) => void;
}) {
  const { t } = useI18n();
  const [textFormat, setTextFormat] = useState<TranscriptFormat>("txt");
  const [includeTimestamps, setIncludeTimestamps] = useState(false);
  const [shortCues, setShortCues] = useState(true);
  const [speakerLabels, setSpeakerLabels] = useState(true);
  const supportsTimestamps = DOC_FORMATS.has(textFormat);
  const supportsShortCues = SUBTITLE_FORMATS.has(textFormat);
  const supportsSpeakerLabels = textFormat !== "json";

  const exportText = useCallback(() => {
    // Read live store state at click time so a rename / replace-in-project
    // that landed while this dialog was mounted can't export a stale snapshot.
    const s = useEditorStore.getState();
    if (s.words.length === 0) return;
    try {
      downloadTranscript(s.words, textFormat, baseName, {
        duration: s.duration,
        cuts: selectCuts(s),
        pauses: selectPlacedInsertions(s),
        rates: selectRates(s),
        speakers: speakersFromWords(s.words, s.speakers),
        ...(supportsTimestamps ? { timestamps: includeTimestamps } : {}),
        ...(supportsShortCues ? { shortCues } : {}),
        ...(supportsSpeakerLabels ? { speakerLabels } : {}),
      });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : en["error.export"]);
    }
  }, [textFormat, supportsTimestamps, supportsShortCues, supportsSpeakerLabels, includeTimestamps, shortCues, speakerLabels, baseName, onError]);

  return (
    <>
      <div className="mb-5 space-y-3">
        <OptionGroup
          label={t("export.format")}
          value={textFormat}
          options={TEXT_FORMATS.map((option) =>
            option.value === "txt"
              ? { ...option, label: t("export.plainText") }
              : option.value === "md"
                ? { ...option, label: t("export.markdown") }
                : option
          )}
          columns={4}
          onChange={setTextFormat}
        />
        {supportsTimestamps && (
          <label className={CHECK_ROW}>
            <input type="checkbox" checked={includeTimestamps} onChange={(e) => setIncludeTimestamps(e.target.checked)} className={CHECKBOX} />
            <span>{t("export.includeTimestamps")}</span>
          </label>
        )}
        {supportsSpeakerLabels && (
          <label className={CHECK_ROW}>
            <input type="checkbox" checked={speakerLabels} onChange={(e) => setSpeakerLabels(e.target.checked)} className={CHECKBOX} />
            <span>{t("export.speakerLabels")}</span>
          </label>
        )}
        {supportsShortCues && (
          <label className={CHECK_ROW}>
            <input type="checkbox" checked={shortCues} onChange={(e) => setShortCues(e.target.checked)} className={CHECKBOX} />
            <span>{t("export.shortCues")}</span>
          </label>
        )}
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          {textFormat === "srt" || textFormat === "vtt"
            ? shortCues
              ? t("export.subtitlesHelpShortCues")
              : t("export.subtitlesHelp")
            : textFormat === "json"
              ? t("export.subtitlesHelp")
              : includeTimestamps
                ? t("export.transcriptHelpTimestamps")
                : t("export.transcriptHelp")}
          {textFormat === "pdf" ? ` ${t("export.transcriptHelpPdf")}` : ""}
        </p>
      </div>
      {errorLine}
      <button
        onClick={exportText}
        disabled={!hasWords}
        className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 text-sm font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
      >
        <Download size={15} />
        {t("export.downloadFormat", { format: textFormat })}
      </button>
    </>
  );
}
