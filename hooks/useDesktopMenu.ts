"use client";

import { useCallback, useEffect, useRef } from "react";
import { isElectron } from "@/lib/platform";
import { deleteProjects, listProjects } from "@/lib/projects";
import { goToProjects, openProjectHere } from "@/lib/projectNavigation";
import { onProjectsChanged } from "@/lib/projectSync";
import { pickProjectBundle } from "@/lib/projectBundle";
import { useBundleRequests } from "@/lib/bundleRequests";
import { useEditorStore } from "@/lib/store";
import { runClipMenuAction } from "@/components/clipMenuState";
import { behindModal, runMenuEdit, watchEditKeys } from "@/lib/editMenu";
import { useDesktopMenuState } from "@/hooks/useDesktopMenuState";
import type { MenuCommand } from "@/types/rescript-desktop";
import { useI18n } from "@/components/I18nProvider";
import { localizeRuntimeMessage } from "@/lib/i18n";

/**
 * Desktop-only bridge for the native File menu.
 *
 * The recent-project list lives in the renderer's IndexedDB, so the menu can't
 * read it directly: we push a snapshot up whenever it could have changed, and
 * handle the commands the menu sends back (open a file or a recent project,
 * delete every project, show the projects home, leave the editor on an
 * intercepted window close). Leaving goes through the same guard as the rest
 * of the app, so it asks before cancelling work in progress or dropping
 * unsaved edits.
 * It also tells the shell which project this window has open, so the window
 * can be titled and "open project X" can go to the window that already has X,
 * and keeps the menus in step with the page: where its keys go, what Edit ›
 * Undo and Redo would take, which Clip items would act and their keys
 * (hooks/useDesktopMenuState.ts).
 *
 * @param openFilePicker Opens the media picker. Published on `window` because
 *   the main process has to invoke it through executeJavaScript to give the
 *   call the user activation a file chooser requires — over plain IPC Chromium
 *   drops the dialog.
 * @param ready False until the page can accept media (cross-origin isolation).
 *   Opening a project waits rather than getting dropped: the menu can open a
 *   window from scratch, and it lands long before isolation settles.
 */
export function useDesktopMenu(openFilePicker: () => void, ready: boolean): void {
  const { locale, t } = useI18n();
  const projectId = useEditorStore((s) => s.projectId);
  const status = useEditorStore((s) => s.status);
  const videoFile = useEditorStore((s) => s.videoFile);
  /** Names from the last snapshot, for the open-elsewhere prompt. */
  const recentNames = useRef(new Map<string, string>());

  const syncRecents = useCallback(async () => {
    if (!window.rescriptDesktop) return;
    try {
      const projects = await listProjects();
      recentNames.current = new Map(projects.map((p) => [p.id, p.name]));
      window.rescriptDesktop.setRecentProjects(
        projects.map(({ id, name }) => ({ id, name }))
      );
    } catch (err) {
      console.warn("Failed to publish recent projects to the app menu.", err);
    }
  }, []);

  // ⌘Z reaches both the page and Edit › Undo's accelerator: one step, not two.
  useEffect(() => (isElectron ? watchEditKeys() : undefined), []);

  // Re-publish on anything that can add, rename or reorder a project: a new
  // project id (first autosave / open), a status change, or coming back to the
  // window after edits elsewhere.
  useEffect(() => {
    if (!isElectron) return;
    void syncRecents();
    const onFocus = () => void syncRecents();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [syncRecents, projectId, status]);

  // Saves from any window (autosave fires every few edits) can reorder or
  // rename the list; coalesce them into one menu rebuild.
  useEffect(() => {
    if (!isElectron) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = onProjectsChanged(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void syncRecents();
      }, 1000);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [syncRecents]);

  // Which project this window is editing, for the window title, the Window
  // menu and routing "open project X" to the window that already has it.
  useEffect(() => {
    window.rescriptDesktop?.setActiveProject?.(
      projectId && videoFile ? { id: projectId, name: videoFile.name } : null
    );
  }, [projectId, videoFile]);

  // What the menus show for this page: Edit's undo steps, Clip's items and
  // their keys, and where the keys go.
  useDesktopMenuState();

  // The whole library, not just the menu's list: every project is "recent".
  const deleteAllProjects = useCallback(async () => {
    try {
      const projects = await listProjects();
      if (projects.length === 0) return;
      const message =
        projects.length === 1
          ? t("confirm.deleteAllProjectsOne", { name: projects[0].name })
          : t("confirm.deleteAllProjects", {
              count: new Intl.NumberFormat(locale).format(projects.length),
            });
      if (!confirm(message)) return;
      // Announced like any deletion: windows with one of them open — this one
      // included — close it without saving it back.
      await deleteProjects(projects.map((p) => p.id));
    } catch (err) {
      console.error(err);
      alert(t("error.deleteProjects"));
    } finally {
      await syncRecents();
    }
  }, [locale, syncRecents, t]);

  const showProjects = useCallback(async () => {
    // The window stays; only the project goes — once it's saved, and after
    // asking if that would cancel work in progress or lose unsaved edits.
    if (await goToProjects(t)) await syncRecents();
  }, [syncRecents, t]);

  const openProject = useCallback(
    async (id: string) => {
      try {
        // Focuses the window that already has it open instead of opening it
        // twice (both copies would autosave over each other).
        await openProjectHere(id, { name: recentNames.current.get(id) ?? id, t });
      } catch (err) {
        console.error(err);
        alert(
          err instanceof Error
            ? localizeRuntimeMessage(err.message, t)
            : t("error.openProject")
        );
        await syncRecents();
      } finally {
        // Settle the shell's "about to open" mark however this went (opened,
        // failed, declined, or focused in another window), and re-report what
        // this window shows now.
        const { projectId: current, videoFile: file } = useEditorStore.getState();
        window.rescriptDesktop?.setActiveProject?.(
          current && file ? { id: current, name: file.name } : null
        );
        window.rescriptDesktop?.settleProjectOpen?.(id);
      }
    },
    [syncRecents, t]
  );

  // File › Open Project… and File › Import Project… reach their pickers here
  // rather than over the command channel; see the note on the parameter. A
  // picked bundle goes to the bundle UI as a request.
  useEffect(() => {
    if (!isElectron) return;
    window.rescriptOpenFilePicker = openFilePicker;
    window.rescriptOpenBundlePicker = () =>
      pickProjectBundle((file) => useBundleRequests.getState().requestImport(file));
    return () => {
      delete window.rescriptOpenFilePicker;
      delete window.rescriptOpenBundlePicker;
    };
  }, [openFilePicker]);

  const run = useCallback(
    (command: MenuCommand) => {
      switch (command.type) {
        case "open-project":
          void openProject(command.id);
          return;
        case "delete-all-projects":
          void deleteAllProjects();
          return;
        // An intercepted window close and File › Show All Projects both leave
        // the project for the home screen, keeping the window.
        case "close-project":
        case "show-projects":
          void showProjects();
          return;
        // File › Export Project… (only enabled while a project is open here).
        case "export-project":
          if (useEditorStore.getState().videoFile) {
            useBundleRequests.getState().requestExport(null);
          }
          return;
        // Clip › …: the same edits as their shortcuts, and like them, none
        // behind the Export dialog or another modal; only an item that would
        // be on now (the menu may have been drawn before a change).
        case "clip": {
          const s = useEditorStore.getState();
          if (!behindModal(s.exportOpen)) runClipMenuAction(command.action, s);
          return;
        }
        // Edit › Undo / Redo: a focused text field's, else the editor's.
        case "edit":
          runMenuEdit(command.action);
          return;
      }
    },
    [deleteAllProjects, openProject, showProjects]
  );

  // Opening a project can't run before the page is cross-origin isolated; hold
  // the last such command and replay it once it is.
  const deferred = useRef<MenuCommand | null>(null);
  const runRef = useRef(run);
  const readyRef = useRef(ready);
  useEffect(() => {
    runRef.current = run;
    readyRef.current = ready;
  }, [run, ready]);

  useEffect(() => {
    if (!ready || !deferred.current) return;
    const command = deferred.current;
    deferred.current = null;
    runRef.current(command);
  }, [ready]);

  // Subscribed once: the callback reads the latest handlers through refs, so a
  // re-subscribe (which re-announces readiness to the main process) isn't
  // needed every time a dependency changes.
  useEffect(() => {
    const desktop = window.rescriptDesktop;
    if (!desktop) return;
    return desktop.onMenuCommand((command: MenuCommand) => {
      if (command.type === "open-project" && !readyRef.current) {
        deferred.current = command;
        return;
      }
      runRef.current(command);
    });
  }, []);
}
