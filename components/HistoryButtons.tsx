"use client";

import { useEffect } from "react";
import { Redo2, Undo2 } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "./I18nProvider";

const BUTTON =
  "flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-500 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200";

/**
 * Undo and redo, named after the step each would take ("Undo Add Pause") in
 * their tooltip and accessible name — and in the desktop app's Edit menu,
 * which this keeps up to date.
 */
export default function HistoryButtons() {
  const { t } = useI18n();
  const undoLabel = useEditorStore((s) => s.past[s.past.length - 1]?.label ?? null);
  const redoLabel = useEditorStore((s) => s.future[0]?.label ?? null);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const undoName = undoLabel ? t(undoLabel) : null;
  const redoName = redoLabel ? t(redoLabel) : null;

  useEffect(() => {
    window.rescriptDesktop?.setEditLabels?.({ undo: undoName, redo: redoName });
  }, [undoName, redoName]);
  // Leaving the editor leaves nothing to undo by name.
  useEffect(() => () => window.rescriptDesktop?.setEditLabels?.({ undo: null, redo: null }), []);

  const undoText = undoName ? t("editor.undoAction", { action: undoName }) : t("editor.undo");
  const redoText = redoName ? t("editor.redoAction", { action: redoName }) : t("editor.redo");
  return (
    <>
      <button type="button" onClick={undo} disabled={!undoLabel} title={undoText} aria-label={undoText} className={BUTTON}>
        <Undo2 size={16} aria-hidden />
      </button>
      <button type="button" onClick={redo} disabled={!redoLabel} title={redoText} aria-label={redoText} className={BUTTON}>
        <Redo2 size={16} aria-hidden />
      </button>
    </>
  );
}
