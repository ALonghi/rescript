"use client";

import { useMemo, type ReactNode } from "react";
import { RotateCcw, SquareSplitHorizontal, Trash2, type LucideIcon } from "lucide-react";
import { isWordCutOut } from "@/lib/edits";
import { selectCuts, selectPlacedInsertions } from "@/lib/editPlan";
import type { MessageKey } from "@/lib/i18n/messages/en";
import { useEditorStore, type EditorState } from "@/lib/store";
import type { ClipSegment, TimeRange } from "@/lib/types";
import { useI18n } from "../I18nProvider";
import { deleteSelection, runClipAction } from "./clipActions";
import { splitCommand } from "./timelineCommands";

/** What S splits now (`splitCommand`): a clip, the copy or pause the playhead is in, or nothing. */
function splitKind(s: EditorState): "clip" | "copy" | "pause" | null {
  const command = splitCommand({
    pauses: selectPlacedInsertions(s),
    cuts: selectCuts(s),
    sceneBoundaries: s.sceneBoundaries,
    duration: s.duration,
    currentTime: s.currentTime,
    insertPlayhead: s.insertPlayhead,
  });
  if (command?.type !== "split-insertion") return command ? "clip" : null;
  return s.insertions.find((i) => i.id === command.id)?.fill.kind === "range" ? "copy" : "pause";
}

const SPLIT_TITLES: Record<NonNullable<ReturnType<typeof splitKind>>, MessageKey> = {
  clip: "timeline.splitTitle",
  copy: "timeline.splitCopyTitle",
  pause: "timeline.splitPauseTitle",
};

/**
 * The timeline header's edit buttons: Split at the playhead (S: the clip,
 * or the pause or copy it's in), Delete the selected marker, pause or clip
 * (⌫, and what ⌫ does to it) and Restore the selected cut or cut words (⌫),
 * each disabled until there's something for it to act on.
 */
export default function TimelineEditButtons({
  ready,
  cuts,
  clips,
}: {
  ready: boolean;
  cuts: TimeRange[];
  clips: ClipSegment[];
}) {
  const words = useEditorStore((s) => s.words);
  const split = useEditorStore(splitKind);
  const selectedClipIndex = useEditorStore((s) => s.selectedClipIndex);
  const selectedCutIndex = useEditorStore((s) => s.selectedCutIndex);
  const selectedWordIds = useEditorStore((s) => s.selectedWordIds);
  const selectedPause = useEditorStore((s) => s.selectedInsertionId);
  const selectedMarker = useEditorStore((s) => s.selectedMarkerId);

  // A clip clicked on the track (words selected are a range, which ⌫ cuts or restores as words).
  const deleteOk =
    selectedMarker !== null ||
    selectedPause !== null ||
    (selectedClipIndex != null && selectedWordIds.length === 0 && clips.some((c) => c.index === selectedClipIndex));
  const deleteTitle: MessageKey =
    selectedMarker !== null
      ? "timeline.menu.deleteMarker"
      : selectedPause !== null
        ? "timeline.deletePauseTitle"
        : deleteOk
          ? "timeline.deleteTitle"
          : "timeline.deleteDisabled";
  const wordsAllCutOut = useMemo(() => {
    if (selectedWordIds.length === 0) return false;
    const idSet = new Set(selectedWordIds);
    let count = 0;
    for (const w of words) {
      if (!idSet.has(w.id)) continue;
      count++;
      if (!isWordCutOut(w, cuts)) return false;
    }
    return count > 0;
  }, [selectedWordIds, words, cuts]);
  const restoreOk = (selectedCutIndex != null && cuts[selectedCutIndex] != null) || wordsAllCutOut;

  return (
    <>
      <EditButton
        icon={SquareSplitHorizontal}
        label="timeline.split"
        title={split ? SPLIT_TITLES[split] : "timeline.splitDisabled"}
        kbd="S"
        enabled={ready && split !== null}
        // As S.
        onPress={() => runClipAction("split", useEditorStore.getState())}
      />
      <EditButton
        icon={Trash2}
        label="timeline.delete"
        title={deleteTitle}
        kbd="⌫"
        enabled={ready && deleteOk}
        // As ⌫: the marker, pause or clip selected (one at a time: each selection lets go of the others).
        onPress={() => deleteSelection(useEditorStore.getState())}
      />
      <EditButton
        icon={RotateCcw}
        label="timeline.restore"
        title={restoreOk ? "timeline.restoreTitle" : "timeline.restoreDisabled"}
        kbd="⌫"
        enabled={ready && restoreOk}
        onPress={() => {
          const store = useEditorStore.getState();
          if (store.selectedCutIndex != null) {
            store.restoreSelectedCut();
          } else if (wordsAllCutOut) {
            store.restoreWords(store.selectedWordIds);
            store.setSelectedWords([]);
          }
        }}
      />
    </>
  );
}

function EditButton({
  icon: Icon,
  label,
  title,
  kbd,
  enabled,
  onPress,
}: {
  icon: LucideIcon;
  label: MessageKey;
  title: MessageKey;
  kbd: ReactNode;
  enabled: boolean;
  onPress: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      disabled={!enabled}
      onClick={onPress}
      title={t(title)}
      className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition ${
        enabled
          ? "cursor-pointer text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 active:scale-[0.97] dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          : "cursor-not-allowed text-zinc-300 dark:text-zinc-600"
      }`}
    >
      <Icon size={13} />
      <span className="hidden lg:inline">{t(label)}</span>
      <kbd
        className={`hidden rounded px-1 py-px text-[10px] font-normal lg:inline ${
          enabled
            ? "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
            : "bg-zinc-100 text-zinc-300 dark:bg-zinc-800 dark:text-zinc-600"
        }`}
      >
        {kbd}
      </kbd>
    </button>
  );
}
