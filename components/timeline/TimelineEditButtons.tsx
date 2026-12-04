"use client";

import type { ReactNode } from "react";
import { RotateCcw, SquareSplitHorizontal, Trash2, type LucideIcon } from "lucide-react";
import { selectCuts, selectPlacedInsertions } from "@/lib/editPlan";
import type { MessageKey } from "@/lib/i18n/messages/en";
import { useEditorStore, type EditorState } from "@/lib/store";
import { useI18n } from "../I18nProvider";
import { clipMenuActs } from "../clipMenuState";
import { deleteSelection, runClipAction, selectionDeleteKind } from "./clipActions";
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
 * or the pause or copy it's in), Delete what's selected (⌫: a marker, a
 * pause or copy, a range, words, a clip) and Restore what's selected and all
 * cut (⌫ there: a cut, a range, words), each on exactly when the key would
 * act (`selectionDeleteKind`).
 */
export default function TimelineEditButtons({ ready }: { ready: boolean }) {
  const split = useEditorStore(splitKind);
  const selectedPause = useEditorStore((s) => s.selectedInsertionId);
  const selectedMarker = useEditorStore((s) => s.selectedMarkerId);
  // What ⌫ would do to the selection, if it would do anything: the buttons
  // are on exactly when the key and Clip › Delete Selection act.
  const action = useEditorStore((s) => {
    const kind = selectionDeleteKind(s);
    return kind && clipMenuActs("delete", s) ? kind : null;
  });
  const deleteOk = action === "delete";
  const restoreOk = action === "restore";
  const deleteTitle: MessageKey = !deleteOk
    ? "timeline.deleteDisabled"
    : selectedMarker !== null
      ? "timeline.menu.deleteMarker"
      : selectedPause !== null
        ? "timeline.deletePauseTitle"
        : "timeline.deleteTitle";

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
        // As ⌫ on what's all cut: a cut, a range or words.
        onPress={() => deleteSelection(useEditorStore.getState())}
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
