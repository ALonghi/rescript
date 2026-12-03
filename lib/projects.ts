/**
 * IndexedDB persistence for Rescript projects.
 *
 * Stores the original media blob + transcript words so a refresh can restore
 * the editor without re-uploading or re-transcribing. There is no cap on the
 * number of projects; the first save asks the browser to keep the storage
 * persistent so it isn't evicted under pressure.
 */

import { isTranscriptSource, type TranscriptSource } from "./source";
import type { TranscriptLanguage } from "./languages";
import {
  DEFAULT_TRANSCRIPT_LANGUAGE,
  isTranscriptLanguage,
} from "./languages";
import type { MediaKind } from "./media";
import type { Insertion, ManualCut, Marker, SceneBoundary, SpeakerInfo, SpeedRegion, Word } from "./types";
import type { CaptionSettings } from "./captionStyle";
import type { AudioSettings } from "./audio/settings";
import type { VolumeRegion } from "./audio/regions";
import { notifyProjectsChanged, notifyProjectsDeleted } from "./projectSync";

const DB_NAME = "rescript-projects";
// v2 adds the "meta" store: a small per-project row (name, times, duration,
// thumbnail) kept next to the full record, so listing projects never has to
// deserialize transcripts. Upgrading backfills it from the existing records.
const DB_VERSION = 2;
/** Full records: media blob, words, cuts, … */
const STORE = "projects";
/** One {@link ProjectMeta} per record, same key. */
const META_STORE = "meta";

export interface ProjectMeta {
  id: string;
  name: string;
  mediaKind: MediaKind;
  duration: number;
  source: TranscriptSource;
  transcriptLanguage: TranscriptLanguage;
  updatedAt: number;
  createdAt: number;
  /** Small JPEG data URL of a frame (video projects only, once generated). */
  thumbnail?: string;
}

/** Read source from a stored row; older saves used `model`. */
function projectSource(row: {
  source?: unknown;
  model?: unknown;
}): TranscriptSource {
  const raw = row.source ?? row.model;
  return isTranscriptSource(raw) ? raw : "base";
}

export interface ProjectRecord extends ProjectMeta {
  words: Word[];
  showDeleted: boolean;
  /** Blade/trim cuts not owned by deleted words (optional for older saves). */
  manualCuts?: ManualCut[];
  /** Scene split points in original media time (optional for older saves). */
  sceneBoundaries?: SceneBoundary[];
  /** Named speakers (optional for older saves — derived from words when missing). */
  speakers?: SpeakerInfo[];
  /**
   * Burned-in caption choices (optional for older saves). Read back through
   * `normalizeCaptionSettings`, which tolerates partial or unknown values.
   */
  captions?: CaptionSettings;
  /**
   * Voice leveling and loudness target (optional for older saves). Read back
   * through `normalizeAudioSettings`.
   */
  audio?: AudioSettings;
  /** Volume set on selections (optional for older saves; `normalizeVolumeRegions`). */
  volumeRegions?: VolumeRegion[];
  /** Pauses and copies added to the edit (optional for older saves; `normalizeInsertions`). */
  insertions?: Insertion[];
  /** Speed set on stretches (optional for older saves; `normalizeSpeedRegions`). */
  speedRegions?: SpeedRegion[];
  /** Markers (optional for older saves; `normalizeMarkers`). */
  markers?: Marker[];
  /** Original media bytes. */
  media: Blob;
  /** MIME type used when reconstructing a File. */
  mediaType: string;
  /**
   * Desktop only: where the original media was on disk when last saved, so the
   * native engine can read it there instead of copying `media` back out. Only
   * trusted while size and mtime still match.
   */
  sourcePath?: string;
  sourceSize?: number;
  sourceMtime?: number;
}

export type ProjectWrite = Omit<ProjectRecord, "id" | "createdAt" | "updatedAt"> & {
  id?: string;
  createdAt?: number;
};

/**
 * A save addressed to a project that no longer exists. It was deleted (in
 * this window or another), and writing it would bring it back.
 */
export class ProjectDeletedError extends Error {
  readonly id: string;

  constructor(id: string) {
    super("That project was deleted.");
    this.name = "ProjectDeletedError";
    this.id = id;
  }
}

/** Why a save failed, as far as the user can do something about it. */
export type SaveError =
  /** Out of storage space: deleting projects frees some. */
  | "quota"
  | "unknown";

/** Sort a failed save into a {@link SaveError}. */
export function classifySaveError(err: unknown): SaveError {
  const name =
    typeof err === "object" && err !== null && "name" in err
      ? (err as { name?: unknown }).name
      : undefined;
  // IndexedDB aborts the write's transaction with a QuotaExceededError
  // DOMException; older Firefox used its own name for the same thing.
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED"
    ? "quota"
    : "unknown";
}

// One shared connection for the page. Opening (and closing) a fresh one per
// call churned connections — every autosave paid an open handshake, and DevTools
// lists the database once per open, which looks like duplicate stores.
let dbPromise: Promise<IDBDatabase> | null = null;
let liveDb: IDBDatabase | null = null;

/** Drop the cached handle so the next call reopens. */
function forgetDb(db: IDBDatabase) {
  if (liveDb !== db) return;
  liveDb = null;
  dbPromise = null;
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        const meta = db.createObjectStore(META_STORE, { keyPath: "id" });
        // Backfill from existing records inside the upgrade transaction. A
        // cursor holds one record at a time, so this stays bounded in memory.
        const tx = req.transaction;
        if (tx) {
          const cursorReq = tx.objectStore(STORE).openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            meta.put(metaFromRecord(cursor.value as StoredRecord));
            cursor.continue();
          };
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      liveDb = db;
      // A held-open connection blocks another tab's upgrade, and the browser can
      // force-close it when reclaiming storage — invalidate the cache for both.
      db.onversionchange = () => {
        db.close();
        forgetDb(db);
      };
      db.onclose = () => forgetDb(db);
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error("Failed to open projects DB."));
    };
  });
  return dbPromise;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed."));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // A failed request bubbles here before the transaction aborts, while
    // tx.error is still null: reject with the request's own error (e.g. a
    // QuotaExceededError from put), so callers can tell what went wrong.
    tx.onerror = (event) => {
      const source = event.target as { error?: DOMException | null } | null;
      reject(source?.error ?? tx.error ?? new Error("IndexedDB transaction failed."));
    };
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

/** A row in the projects store (older saves may carry `model`, no `source`). */
type StoredRecord = Omit<ProjectRecord, "thumbnail"> & { model?: unknown };

/** The list-view fields of a stored record (or meta row), normalized. */
function metaFromRecord(
  row: Omit<ProjectMeta, "source" | "thumbnail"> & {
    source?: unknown;
    model?: unknown;
    thumbnail?: unknown;
  }
): ProjectMeta {
  return {
    id: row.id,
    name: row.name,
    mediaKind: row.mediaKind,
    duration: row.duration,
    source: projectSource(row),
    transcriptLanguage: isTranscriptLanguage(row.transcriptLanguage)
      ? row.transcriptLanguage
      : DEFAULT_TRANSCRIPT_LANGUAGE,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    ...(typeof row.thumbnail === "string" && row.thumbnail
      ? { thumbnail: row.thumbnail }
      : {}),
  };
}

/**
 * List projects newest-first (metadata only — no media/words payloads).
 *
 * Reads the small "meta" rows plus the record store's primary keys (keys only,
 * no values), so cost scales with the number of projects, not their size.
 * Records whose meta row is missing are repaired from the full record.
 */
export async function listProjects(): Promise<ProjectMeta[]> {
  const db = await openDb();
  const tx = db.transaction([STORE, META_STORE], "readonly");
  const metaReq = tx.objectStore(META_STORE).getAll() as IDBRequest<ProjectMeta[]>;
  const keysReq = tx.objectStore(STORE).getAllKeys();
  const [metaRows, recordKeys] = await Promise.all([idbReq(metaReq), idbReq(keysReq)]);
  await txDone(tx);

  const recordIds = new Set(recordKeys.map(String));
  const metas = metaRows.filter((m) => recordIds.has(m.id)).map(metaFromRecord);
  if (metas.length < recordIds.size) {
    const known = new Set(metas.map((m) => m.id));
    const missing = [...recordIds].filter((id) => !known.has(id));
    metas.push(...(await repairMeta(missing)));
  }
  return metas.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Rebuild meta rows for records that lack one. Best-effort. */
async function repairMeta(ids: string[]): Promise<ProjectMeta[]> {
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, META_STORE], "readwrite");
    const records = tx.objectStore(STORE);
    const meta = tx.objectStore(META_STORE);
    const repaired: ProjectMeta[] = [];
    for (const id of ids) {
      const row = await idbReq(records.get(id) as IDBRequest<StoredRecord | undefined>);
      if (!row) continue;
      const m = metaFromRecord(row);
      meta.put(m);
      repaired.push(m);
    }
    await txDone(tx);
    return repaired;
  } catch (err) {
    console.warn("Failed to repair project metadata.", err);
    return [];
  }
}

/** Metadata for one project (cheap — no media or transcript). */
export async function getProjectMeta(id: string): Promise<ProjectMeta | null> {
  const db = await openDb();
  const tx = db.transaction(META_STORE, "readonly");
  const row = await idbReq(
    tx.objectStore(META_STORE).get(id) as IDBRequest<ProjectMeta | undefined>
  );
  await txDone(tx);
  return row ? metaFromRecord(row) : null;
}

export async function getProject(id: string): Promise<ProjectRecord | null> {
  const db = await openDb();
  const tx = db.transaction([STORE, META_STORE], "readonly");
  const rowReq = tx.objectStore(STORE).get(id) as IDBRequest<StoredRecord | undefined>;
  const metaReq = tx.objectStore(META_STORE).get(id) as IDBRequest<ProjectMeta | undefined>;
  const [row, meta] = await Promise.all([idbReq(rowReq), idbReq(metaReq)]);
  await txDone(tx);
  if (!row) return null;
  return {
    ...row,
    source: projectSource(row),
    ...(meta?.thumbnail ? { thumbnail: meta.thumbnail } : {}),
  };
}

/**
 * Save a project, then tell other windows / tabs the list changed. Returns
 * the id.
 *
 * Without an `id` this creates a project. With one it replaces that project,
 * keeping its createdAt and library thumbnail — or, if it no longer exists,
 * throws {@link ProjectDeletedError} and writes nothing: the project was
 * deleted, and saving it again would resurrect it.
 */
export async function putProject(input: ProjectWrite): Promise<string> {
  const now = Date.now();
  const id = input.id ?? crypto.randomUUID();
  const db = await openDb();
  const tx = db.transaction([STORE, META_STORE], "readwrite");
  const store = tx.objectStore(STORE);
  const metaStore = tx.objectStore(META_STORE);

  // Everything below happens in the same transaction as the write, so a
  // delete can't land between the check and the put, and overlapping saves
  // can't interleave and lose createdAt or the thumbnail. The meta row is
  // small; only fall back to the full record if it's somehow missing.
  let createdAt = input.createdAt;
  let thumbnail = input.thumbnail;
  if (input.id !== undefined) {
    // Nothing has been written, so the transaction just commits empty.
    if ((await idbReq(store.count(id))) === 0) throw new ProjectDeletedError(id);
    if (createdAt === undefined || thumbnail === undefined) {
      const existing = await idbReq(
        metaStore.get(id) as IDBRequest<ProjectMeta | undefined>
      );
      createdAt ??= existing?.createdAt;
      thumbnail ??= existing?.thumbnail;
      if (!existing && createdAt === undefined) {
        const row = await idbReq(store.get(id) as IDBRequest<StoredRecord | undefined>);
        createdAt = row?.createdAt;
      }
    }
  }

  const record: StoredRecord = {
    id,
    name: input.name,
    mediaKind: input.mediaKind,
    duration: input.duration,
    source: isTranscriptSource(input.source) ? input.source : "base",
    transcriptLanguage: isTranscriptLanguage(input.transcriptLanguage)
      ? input.transcriptLanguage
      : DEFAULT_TRANSCRIPT_LANGUAGE,
    words: input.words,
    showDeleted: input.showDeleted,
    manualCuts: input.manualCuts ?? [],
    sceneBoundaries: input.sceneBoundaries ?? [],
    speakers: input.speakers ?? [],
    ...(input.captions ? { captions: input.captions } : {}),
    ...(input.audio ? { audio: input.audio } : {}),
    ...(input.volumeRegions ? { volumeRegions: input.volumeRegions } : {}),
    ...(input.insertions ? { insertions: input.insertions } : {}),
    ...(input.speedRegions ? { speedRegions: input.speedRegions } : {}),
    ...(input.markers ? { markers: input.markers } : {}),
    media: input.media,
    mediaType: input.mediaType,
    ...(input.sourcePath
      ? {
          sourcePath: input.sourcePath,
          sourceSize: input.sourceSize,
          sourceMtime: input.sourceMtime,
        }
      : {}),
    createdAt: createdAt ?? now,
    updatedAt: now,
  };

  store.put(record);
  metaStore.put(metaFromRecord({ ...record, thumbnail }));

  await txDone(tx);
  notifyProjectsChanged();
  void requestPersistentStorage();
  return id;
}

/**
 * Attach a thumbnail to a saved project without touching the record itself
 * (or its updatedAt). Returns false when the project no longer exists.
 */
export async function setProjectThumbnail(id: string, thumbnail: string): Promise<boolean> {
  const db = await openDb();
  const tx = db.transaction(META_STORE, "readwrite");
  const store = tx.objectStore(META_STORE);
  const existing = await idbReq(store.get(id) as IDBRequest<ProjectMeta | undefined>);
  if (existing) store.put({ ...existing, thumbnail });
  await txDone(tx);
  if (existing) notifyProjectsChanged();
  return existing !== undefined;
}

/**
 * Delete projects in one transaction, then announce it: a window or tab that
 * has one open closes it without saving (see `notifyProjectsDeleted`).
 */
export async function deleteProjects(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openDb();
  const tx = db.transaction([STORE, META_STORE], "readwrite");
  const records = tx.objectStore(STORE);
  const meta = tx.objectStore(META_STORE);
  for (const id of ids) {
    records.delete(id);
    meta.delete(id);
  }
  await txDone(tx);
  notifyProjectsDeleted(ids);
}

export function deleteProject(id: string): Promise<void> {
  return deleteProjects([id]);
}

let persistRequested = false;

/**
 * Ask the browser to keep this origin's storage when it's under pressure, so
 * saved projects aren't evicted. Asked once per page; best-effort (browsers may
 * decline silently, and Electron grants it).
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (persistRequested) return false;
  persistRequested = true;
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
    if (!storage?.persist) return false;
    if (storage.persisted && (await storage.persisted())) return true;
    return await storage.persist();
  } catch (err) {
    console.warn("Persistent storage request failed.", err);
    return false;
  }
}

export interface StorageUsage {
  /** Bytes this origin is using. */
  usage: number;
  /** Bytes this origin may use. */
  quota: number;
}

/** Storage used / available to this origin, or null when unknown. */
export async function getStorageUsage(): Promise<StorageUsage | null> {
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
    if (!storage?.estimate) return null;
    const { usage, quota } = await storage.estimate();
    if (typeof usage !== "number" || typeof quota !== "number" || quota <= 0) return null;
    return { usage, quota };
  } catch {
    return null;
  }
}

/** Reconstruct a File from a stored project for preview/export. */
export function fileFromProject(project: ProjectRecord): File {
  return new File([project.media], project.name, {
    type: project.mediaType || project.media.type || undefined,
    lastModified: project.updatedAt,
  });
}
