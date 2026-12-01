/**
 * Moving between projects: back to the projects home, switching in place, or
 * opening one in another window / tab. Leaving a project saves it first, and
 * asks before throwing anything away — work still running (loading,
 * transcribing, exporting), or edits that couldn't be saved.
 */

import { cancelProjectAutosave, flushProjectAutosave } from "./autosave";
import type { MessageKey, Translate } from "./i18n";
import { isProjectOpenElsewhere, type DeletionSource } from "./projectSync";
import { useEditorStore } from "./store";
import type { EditorStatus } from "./types";

/** Query parameter a fresh tab / window reads to open a project on load. */
export const PROJECT_URL_PARAM = "project";

/** Work in progress that leaving the project would cancel. */
export type BusyTask = "preparing" | "transcribing" | "exporting";

/** What the editor is busy with in `status`, or null if leaving loses nothing. */
export function projectBusyTask(status: EditorStatus): BusyTask | null {
  return status === "preparing" || status === "transcribing" || status === "exporting"
    ? status
    : null;
}

const LEAVE_BUSY_PROMPTS: Record<BusyTask, MessageKey> = {
  preparing: "confirm.leavePreparing",
  transcribing: "confirm.leaveTranscribing",
  exporting: "confirm.leaveExporting",
};

/**
 * Whether this window may leave its project now. Leaving while something is
 * running cancels it, so that asks first; otherwise it's simply true.
 *
 * The one guard for every way out of a project — the project switcher, the
 * top bar's logo, File-menu commands, closing the window. (The switcher
 * disables its items instead while busy, from the same {@link projectBusyTask}.)
 */
export function canLeaveProject(t: Translate): boolean {
  const task = projectBusyTask(useEditorStore.getState().status);
  return task === null || confirm(t(LEAVE_BUSY_PROMPTS[task]));
}

/**
 * Write the open project as it is now. Resolves false when that failed, so
 * its latest edits exist only in memory; true when it's saved or there's
 * nothing to save. Never throws.
 */
export async function saveCurrentProject(): Promise<boolean> {
  try {
    await flushProjectAutosave();
  } catch (err) {
    console.warn("Failed to save the current project.", err);
  }
  return useEditorStore.getState().saveError === null;
}

/**
 * Get the open project ready to be left: confirm if that cancels work in
 * progress ({@link canLeaveProject}), save it, and if the save fails, confirm
 * leaving without it. Resolves false when the user chose to stay.
 */
export async function prepareToLeaveProject(t: Translate): Promise<boolean> {
  if (!canLeaveProject(t)) return false;
  if (await saveCurrentProject()) return true;
  const name = useEditorStore.getState().videoFile?.name ?? "";
  return confirm(t("confirm.leaveUnsaved", { name }));
}

/**
 * Leave the editor for the projects home screen, once it's safe to (see
 * {@link prepareToLeaveProject}). Resolves false when the user chose to stay.
 */
export async function goToProjects(t: Translate): Promise<boolean> {
  // Already there: nothing to leave, and a reset would only drop choices
  // made on the home screen (such as a transcript picked for import).
  if (useEditorStore.getState().status === "idle") return true;
  if (!(await prepareToLeaveProject(t))) return false;
  // The save may have found the project deleted elsewhere and closed it
  // already, leaving a notice that says why; resetting again would clear it.
  if (useEditorStore.getState().status !== "idle") useEditorStore.getState().reset();
  return true;
}

export type OpenProjectOutcome =
  /** The project is now open in this window. */
  | "opened"
  /** Another desktop window already had it open and was brought forward. */
  | "focused-elsewhere"
  /**
   * The user declined: a second copy of a project open in another tab, or
   * leaving the current project (busy, or its latest edits unsaved).
   */
  | "cancelled";

/**
 * Open a saved project in this window, leaving the current one safely first
 * (see {@link prepareToLeaveProject}).
 *
 * On desktop, a project already open in another window is focused there rather
 * than opened twice. On the web, opening one that another tab has open asks
 * first.
 *
 * Throws what `openProject` throws (e.g. the project no longer exists).
 */
export async function openProjectHere(
  id: string,
  { name, t }: { name: string; t: Translate }
): Promise<OpenProjectOutcome> {
  const store = useEditorStore.getState();
  if (store.projectId === id && store.status !== "idle") return "opened";

  const desktop = typeof window === "undefined" ? undefined : window.rescriptDesktop;
  if (desktop?.focusProjectWindow) {
    if (await desktop.focusProjectWindow(id)) return "focused-elsewhere";
  } else if (await isProjectOpenElsewhere(id)) {
    if (!confirm(t("confirm.openElsewhere", { name }))) return "cancelled";
  }

  if (!(await prepareToLeaveProject(t))) return "cancelled";
  await useEditorStore.getState().openProject(id);
  return "opened";
}

/**
 * Close the open project if it's among `ids`, which were just deleted: drop
 * its pending save (writing it would recreate it) and go back to the projects
 * home. A deletion in another window / tab leaves a notice there saying why.
 */
export function leaveDeletedProject(ids: readonly string[], source: DeletionSource): void {
  const { projectId, videoFile } = useEditorStore.getState();
  if (projectId === null || !ids.includes(projectId)) return;
  cancelProjectAutosave();
  const store = useEditorStore.getState();
  store.reset();
  if (source === "elsewhere") {
    store.setHomeNotice({ kind: "deleted-elsewhere", name: videoFile?.name ?? "" });
  }
}

/** URL that opens `projectId` (or the home screen) in a fresh tab / window. */
export function projectUrl(projectId?: string): string {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  if (projectId) url.searchParams.set(PROJECT_URL_PARAM, projectId);
  return url.toString();
}

/**
 * Open another window (desktop) or tab (web), optionally on a project.
 * The current window keeps whatever it has open.
 */
export function openProjectInNewWindow(projectId?: string): void {
  void saveCurrentProject();
  const desktop = window.rescriptDesktop;
  if (desktop?.openWindow) {
    desktop.openWindow(projectId);
    return;
  }
  window.open(projectUrl(projectId), "_blank", "noopener");
}

/**
 * Read (and strip) the `?project=` parameter a new tab was opened with.
 * Returns null when there isn't one.
 */
export function takeProjectFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const url = new URL(window.location.href);
  const id = url.searchParams.get(PROJECT_URL_PARAM);
  if (!id) return null;
  url.searchParams.delete(PROJECT_URL_PARAM);
  window.history.replaceState(window.history.state, "", url.toString());
  return id;
}
