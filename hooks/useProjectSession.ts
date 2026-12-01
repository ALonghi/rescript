"use client";

import { useEffect, useRef } from "react";
import { useI18n } from "@/components/I18nProvider";
import { localizeRuntimeMessage } from "@/lib/i18n";
import { getProjectMeta } from "@/lib/projects";
import {
  leaveDeletedProject,
  openProjectHere,
  saveCurrentProject,
  takeProjectFromUrl,
} from "@/lib/projectNavigation";
import { onProjectsDeleted, setOpenProject } from "@/lib/projectSync";
import { useEditorStore } from "@/lib/store";

/**
 * Ties this window / tab to the project it's editing:
 *
 *  - announces the open project to other windows and tabs, so they can warn
 *    before opening it a second time (the store clears the id on the home
 *    screen, so nothing is claimed there);
 *  - closes it, without saving, when it's deleted — here or in another window
 *    or tab — since a save would bring it back;
 *  - saves it when the desktop app is about to quit;
 *  - opens the project a new tab / window was launched with (`?project=id`),
 *    once the media engine can take it.
 *
 * @param ready False until the page can accept media (cross-origin isolation).
 */
export function useProjectSession(ready: boolean): void {
  const { t } = useI18n();
  const projectId = useEditorStore((s) => s.projectId);

  useEffect(() => {
    setOpenProject(projectId);
  }, [projectId]);
  useEffect(() => () => setOpenProject(null), []);

  useEffect(() => onProjectsDeleted(leaveDeletedProject), []);

  // Quitting closes windows without waiting for the debounced autosave; the
  // shell asks each window to save first, and waits (briefly) for the answer.
  useEffect(() => window.rescriptDesktop?.onFlushBeforeQuit?.(saveCurrentProject), []);

  // Read the deep link once per page load. A ref, because Strict Mode re-runs
  // the effect and a second read would find the parameter already stripped.
  const linked = useRef<string | null | undefined>(undefined);
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (linked.current === undefined) linked.current = takeProjectFromUrl();
    const id = linked.current;
    if (!ready || !id) return;
    linked.current = null;
    void (async () => {
      const translate = tRef.current;
      try {
        // Only for the "already open in another tab" prompt.
        const name = (await getProjectMeta(id).catch(() => null))?.name ?? id;
        await openProjectHere(id, { name, t: translate });
      } catch (err) {
        console.error(err);
        alert(
          err instanceof Error
            ? localizeRuntimeMessage(err.message, translate)
            : translate("error.openProject")
        );
      }
    })();
  }, [ready]);
}
