/**
 * Cross-window / cross-tab coordination for saved projects.
 *
 * Every window of the desktop app (same app:// origin) and every browser tab
 * shares one IndexedDB, so they share one project list. A BroadcastChannel
 * lets them:
 *   - refresh their project lists when another window saves or deletes one;
 *   - close a project another window deleted, rather than autosave it back
 *     into existence;
 *   - ask whether a project is already open somewhere else, so it isn't
 *     edited in two places at once (both would autosave over each other).
 *
 * BroadcastChannel never delivers to the posting context, so local listeners
 * are called directly as well.
 */

const CHANNEL_NAME = "rescript-projects";

/** Where a deletion happened, as seen from this window / tab. */
export type DeletionSource = "here" | "elsewhere";

/** Called with projects that were just deleted. */
export type DeleteListener = (ids: string[], source: DeletionSource) => void;

type SyncMessage =
  | { type: "changed" }
  | { type: "deleted"; ids: string[] }
  | { type: "who-has"; id: string; nonce: string }
  | { type: "has"; id: string; nonce: string };

let channel: BroadcastChannel | null = null;
let openProjectId: string | null = null;
const changeListeners = new Set<() => void>();
const deleteListeners = new Set<DeleteListener>();
const pendingQueries = new Map<string, () => void>();
/**
 * Projects this context knows were deleted, and where. Ids are never reused,
 * so this only grows, by one short entry per deletion.
 */
const deletedProjects = new Map<string, DeletionSource>();

function getChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") {
    return null;
  }
  channel = new BroadcastChannel(CHANNEL_NAME);
  channel.onmessage = (event: MessageEvent<SyncMessage>) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "changed":
        emitChanged();
        return;
      case "deleted": {
        if (!Array.isArray(msg.ids)) return;
        // Already known (autosave found it gone first): nothing new to act on.
        const fresh = msg.ids.filter(
          (id): id is string => typeof id === "string" && !deletedProjects.has(id)
        );
        for (const id of fresh) deletedProjects.set(id, "elsewhere");
        if (fresh.length > 0) emitDeleted(fresh, "elsewhere");
        emitChanged();
        return;
      }
      case "who-has":
        if (openProjectId !== null && msg.id === openProjectId) {
          channel?.postMessage({ type: "has", id: msg.id, nonce: msg.nonce } satisfies SyncMessage);
        }
        return;
      case "has":
        pendingQueries.get(msg.nonce)?.();
        return;
    }
  };
  return channel;
}

function emitChanged(): void {
  for (const listener of changeListeners) {
    try {
      listener();
    } catch (err) {
      console.warn("Project list listener failed.", err);
    }
  }
}

function emitDeleted(ids: string[], source: DeletionSource): void {
  for (const listener of deleteListeners) {
    try {
      listener([...ids], source);
    } catch (err) {
      console.warn("Project deletion listener failed.", err);
    }
  }
}

/** Announce that the saved project list changed (save, delete, rename). */
export function notifyProjectsChanged(): void {
  getChannel()?.postMessage({ type: "changed" } satisfies SyncMessage);
  emitChanged();
}

/**
 * Announce projects whose deletion just committed. Wherever one of them is
 * open — this window included — it closes without saving (a save would
 * recreate it), and project lists refresh.
 */
export function notifyProjectsDeleted(ids: readonly string[]): void {
  if (ids.length === 0) return;
  for (const id of ids) deletedProjects.set(id, "here");
  getChannel()?.postMessage({ type: "deleted", ids: [...ids] } satisfies SyncMessage);
  emitDeleted([...ids], "here");
  emitChanged();
}

/**
 * A save found `id` missing from storage: deleted before this window heard
 * about it, or while a save of it was on the way. Treated as a deletion, so a
 * window showing it closes it. Safe to report more than once.
 */
export function reportDeletedProject(id: string): void {
  if (!deletedProjects.has(id)) deletedProjects.set(id, "elsewhere");
  emitDeleted([id], deletedProjects.get(id) ?? "elsewhere");
}

/** Whether `id` was deleted, here or in a window / tab this one heard from. */
export function wasProjectDeleted(id: string): boolean {
  return deletedProjects.has(id);
}

/**
 * Subscribe to project list changes from this window or any other.
 * Returns an unsubscribe function.
 */
export function onProjectsChanged(listener: () => void): () => void {
  getChannel();
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/**
 * Subscribe to deletions, here or in any other window / tab.
 * Returns an unsubscribe function.
 */
export function onProjectsDeleted(listener: DeleteListener): () => void {
  getChannel();
  deleteListeners.add(listener);
  return () => {
    deleteListeners.delete(listener);
  };
}

/** Record which project this window is editing (null on the home screen). */
export function setOpenProject(id: string | null): void {
  getChannel();
  openProjectId = id;
}

/**
 * Whether another window or tab currently has `id` open. Answers within
 * `timeoutMs`; resolves false when nothing replies (or there's no channel).
 */
export function isProjectOpenElsewhere(id: string, timeoutMs = 200): Promise<boolean> {
  const ch = getChannel();
  if (!ch) return Promise.resolve(false);
  const nonce =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingQueries.delete(nonce);
      resolve(false);
    }, timeoutMs);
    pendingQueries.set(nonce, () => {
      clearTimeout(timer);
      pendingQueries.delete(nonce);
      resolve(true);
    });
    ch.postMessage({ type: "who-has", id, nonce } satisfies SyncMessage);
  });
}
