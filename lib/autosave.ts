/**
 * Autosave of the editor's project into IndexedDB.
 *
 * Edits schedule a debounced save; leaving a project flushes it. Each write
 * saves the editor state as it was when the write was asked for, and writes
 * run one at a time, in order — so a project swapped out mid-save is saved as
 * it was, never as whatever replaced it.
 *
 * How the last write went is mirrored into the store (`saveError`) for the
 * editor's "Not saved" indicator, and returned to callers that need to know
 * before moving on.
 */

import { registerAutosaveScheduler, useEditorStore } from "./store";
import {
  classifySaveError,
  ProjectDeletedError,
  putProject,
  type ProjectWrite,
} from "./projects";
import { reportDeletedProject, wasProjectDeleted } from "./projectSync";
import { sourceHintFor } from "./nativeMedia";
import { ensureProjectThumbnail } from "./projectThumbnail";

const DEBOUNCE_MS = 500;

/** How a save went. */
export type SaveOutcome =
  | "saved"
  /** Nothing to save: no project, still loading or transcribing, or empty. */
  | "skipped"
  /** The write failed (storage full, …); the edits exist only in memory. */
  | "failed"
  /** The project was deleted, here or elsewhere; writing it would recreate it. */
  | "deleted";

type EditorState = ReturnType<typeof useEditorStore.getState>;

/** One write: the project as the editor had it when the write was asked for. */
interface Snapshot {
  /** The loaded file's object URL — a new one for every file or project opened. */
  mediaUrl: string;
  projectId: string | null;
  file: File;
  project: Omit<ProjectWrite, "id" | "createdAt">;
}

interface QueuedWrite {
  snapshot: Snapshot;
  done: Promise<SaveOutcome>;
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** The last write in the queue; each starts when the one before it settles. */
let tail: Promise<unknown> = Promise.resolve();
/**
 * The newest queued write, until it starts. A newer snapshot of the same load
 * replaces its own, so a burst of requests costs one write.
 */
let waiting: QueuedWrite | null = null;
/**
 * The project the last first-save created, and for which load. A write
 * captured before that id reached the editor saves into it instead of creating
 * a second project. Writes run in order and a load never comes back, so the
 * latest one is all that's needed.
 */
let created: { mediaUrl: string; id: string } | null = null;

/** The editor's project as a write, or null when there's nothing worth saving. */
function capture(s: EditorState): Snapshot | null {
  // Loading or transcribing, the transcript isn't final yet. An export
  // doesn't change it, so a project mid-export still saves.
  if (s.status !== "ready" && s.status !== "exporting") return null;
  if (!s.videoFile || !s.mediaKind || !s.mediaUrl) return null;
  if (
    s.words.length === 0 &&
    s.manualCuts.length === 0 &&
    s.sceneBoundaries.length === 0
  ) {
    return null;
  }
  const source = sourceHintFor(s.videoFile);
  return {
    mediaUrl: s.mediaUrl,
    projectId: s.projectId,
    file: s.videoFile,
    project: {
      name: s.videoFile.name,
      mediaKind: s.mediaKind,
      duration: s.duration,
      source: s.source,
      transcriptLanguage: s.transcriptLanguage,
      words: s.words,
      showDeleted: s.showDeleted,
      manualCuts: s.manualCuts,
      sceneBoundaries: s.sceneBoundaries,
      speakers: s.speakers,
      captions: s.captions,
      audio: s.audioSettings,
      volumeRegions: s.volumeRegions,
      insertions: s.insertions,
      speedRegions: s.speedRegions,
      markers: s.markers,
      media: s.videoFile,
      mediaType: s.videoFile.type,
      ...(source
        ? {
            sourcePath: source.path,
            sourceSize: source.size,
            sourceMtime: source.mtime,
          }
        : {}),
    },
  };
}

function enqueue(snapshot: Snapshot): Promise<SaveOutcome> {
  if (waiting && waiting.snapshot.mediaUrl === snapshot.mediaUrl) {
    waiting.snapshot = snapshot;
    return waiting.done;
  }
  const queued: QueuedWrite = {
    snapshot,
    done: tail
      .then(() => {
        // Written as it stands from here on; newer requests queue behind it.
        if (waiting === queued) waiting = null;
        return write(queued.snapshot);
      })
      .catch((err: unknown) => {
        console.warn("Failed to autosave project.", err);
        return "failed" as const;
      }),
  };
  waiting = queued;
  tail = queued.done;
  return queued.done;
}

async function write(snapshot: Snapshot): Promise<SaveOutcome> {
  const id =
    snapshot.projectId ??
    (created?.mediaUrl === snapshot.mediaUrl ? created.id : null);
  if (id !== null && wasProjectDeleted(id)) {
    // Already known to be deleted, yet still being saved: this window may have
    // opened it while the deletion was in flight, after hearing about it. Close
    // it like any deletion, or its edits would be dropped here without a word.
    reportDeletedProject(id);
    return "deleted";
  }
  const showing = () => useEditorStore.getState().mediaUrl === snapshot.mediaUrl;

  let savedId: string;
  try {
    savedId = await putProject({ ...snapshot.project, id: id ?? undefined });
  } catch (err) {
    if (err instanceof ProjectDeletedError) {
      // Deleted before this window heard about it: close it like any deletion.
      reportDeletedProject(err.id);
      return "deleted";
    }
    console.warn("Failed to autosave project.", err);
    if (showing()) useEditorStore.setState({ saveError: classifySaveError(err) });
    return "failed";
  }

  if (id === null) created = { mediaUrl: snapshot.mediaUrl, id: savedId };
  // Adopt the id (and clear a failure) only while the editor still shows what
  // was saved: it may have moved on mid-write (home, another project, a new
  // file — each gets a fresh media URL), and tagging that state with this id
  // would save it over this project.
  const now = useEditorStore.getState();
  if (
    now.mediaUrl === snapshot.mediaUrl &&
    (now.projectId !== savedId || now.saveError !== null)
  ) {
    useEditorStore.setState({ projectId: savedId, saveError: null });
  }
  // Deleted while this write was on its way — e.g. a first save, listed and
  // deleted in another window before the editor knew the id. Now that it
  // does, close the project like any deletion.
  if (wasProjectDeleted(savedId)) {
    reportDeletedProject(savedId);
    return "deleted";
  }
  // A library poster frame for video projects that lack one — made in the
  // background, once per project per page; a no-op on later saves.
  if (snapshot.project.mediaKind === "video") {
    void ensureProjectThumbnail(savedId, snapshot.file);
  }
  return "saved";
}

function clearTimer(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

export function scheduleProjectAutosave(): void {
  if (typeof window === "undefined") return;
  clearTimer();
  timer = setTimeout(() => {
    timer = null;
    void flushProjectAutosave();
  }, DEBOUNCE_MS);
}

/**
 * Save the editor's project now, dropping any pending debounce, and wait for
 * it — and for every write queued before it. Never rejects.
 */
export function flushProjectAutosave(): Promise<SaveOutcome> {
  clearTimer();
  const snapshot = capture(useEditorStore.getState());
  if (snapshot) return enqueue(snapshot);
  // Nothing to save now, but writes already queued (perhaps for this very
  // project) should land before the caller moves on.
  return tail.then(() => "skipped" as const);
}

/**
 * Drop the pending debounced save: the project it was for was deleted. Writes
 * already queued for a deleted project skip themselves.
 */
export function cancelProjectAutosave(): void {
  clearTimer();
}

// Edits schedule saves through the store; from now on, synchronously.
registerAutosaveScheduler(scheduleProjectAutosave);

// A pending debounced save belongs to the project that was on screen when it
// was scheduled. If that project is swapped out first — another one opened in
// its place, the home screen, a new file — write the state it had then, not
// whatever replaced it (which the timer would find, and skip). This is what
// keeps edits made while a switch is loading the next project.
useEditorStore.subscribe((state, prev) => {
  if (!timer || state.mediaUrl === prev.mediaUrl) return;
  clearTimer();
  const snapshot = capture(prev);
  if (snapshot) void enqueue(snapshot);
});
