/**
 * The edits the keyboard and the desktop's Clip menu make without a pointer:
 * at the playhead (Split, Add Pause, Trim Start / End to Playhead) or on the
 * selection (Delete). One place, so the shortcut, the menu bar and the
 * timeline's context menu (./timelineMenu.ts, which shows the same keys)
 * always do the same thing.
 */
import { getClipSegments, getCutRanges, getKeepRanges, isWordCutOut } from "@/lib/edits";
import { selectPlacedInsertions } from "@/lib/editPlan";
import type { EditorState } from "@/lib/store";
import { playheadCommand, runTimelineCommand } from "./timelineMenu";

/** Mirrors `ClipMenuAction` in types/rescript-desktop.d.ts. */
export type ClipAction = "split" | "add-pause" | "trim-start" | "trim-end" | "delete";

/**
 * Delete what's selected: a pause; a cut (restore it — also how cut words
 * clicked on the timeline come back); words (cut them, or restore them when
 * they're all cut already); or a clip clicked with no words. Returns whether
 * there was a selection to act on.
 */
export function deleteSelection(s: EditorState): boolean {
  if (s.selectedInsertionId != null) {
    s.removeInsertion(s.selectedInsertionId);
    return true;
  }
  if (s.selectedCutIndex != null) {
    s.restoreSelectedCut();
    return true;
  }
  if (s.selectedWordIds.length > 0) {
    const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
    const selected = s.words.filter((w) => s.selectedWordIds.includes(w.id));
    const allCutOut = selected.length > 0 && selected.every((w) => isWordCutOut(w, cuts));
    if (allCutOut) s.restoreWords(s.selectedWordIds);
    else s.deleteWords(s.selectedWordIds);
    s.setSelectedWords([]);
    return true;
  }
  if (s.selectedClipIndex != null) {
    s.deleteSelectedClip();
    return true;
  }
  return false;
}

const PLAYHEAD_KEYS = { "add-pause": "p", "trim-start": "q", "trim-end": "w" } as const;

/** Carry out `action` on the editor as it stands; returns whether it applied. */
export function runClipAction(action: ClipAction, s: EditorState): boolean {
  if (s.status !== "ready") return false;
  if (action === "delete") return deleteSelection(s);
  if (action === "split") return s.splitAtPlayhead();
  const key = PLAYHEAD_KEYS[action];
  if (!key) return false;
  const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
  const command = playheadCommand(key, {
    words: s.words,
    clips: getClipSegments(getKeepRanges(cuts, s.duration), s.sceneBoundaries),
    pauses: selectPlacedInsertions(s),
    currentTime: s.currentTime,
    insertPlayhead: s.insertPlayhead,
  });
  if (!command) return false;
  runTimelineCommand(command, s);
  return true;
}
