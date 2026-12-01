/**
 * Project bundles: a saved project as one portable `.rescript` file, for
 * backups, moving to another machine, or handing to a collaborator. Offline,
 * like everything else — nothing here touches the network.
 *
 * A bundle is a store-only ZIP:
 *   manifest.json     format, schema version, app version, and the project's
 *                     edit state and settings (lib/bundle/manifest.ts)
 *   media/<name>      the source media, unless exported "project only"
 *
 * Export streams the media from IndexedDB (or, on desktop, straight from the
 * original file on disk) into the archive without holding it in memory: the
 * web build assembles a Blob out of references to the stored media and
 * downloads it; the desktop app has the main process write the file the user
 * picks in a Save dialog (electron/bundle.ts).
 *
 * Import treats the file as untrusted: the ZIP structure is bounds-checked,
 * the manifest validated strictly and its checksum verified, the media
 * checksum verified while streaming. The media is never copied out of the
 * bundle by hand — it's a slice of the picked file that IndexedDB stores
 * directly. Every import creates a new project; nothing is overwritten.
 */

import { crc32Blob } from "./bundle/crc32";
import { BundleError, isBundleError } from "./bundle/errors";
import {
  BUNDLE_EXTENSION,
  BUNDLE_MIME_TYPE,
  buildManifest,
  MANIFEST_LIMITS,
  MANIFEST_PATH,
  parseManifest,
  type BundleManifest,
  type ManifestSource,
} from "./bundle/manifest";
import {
  checkMediaIdentity,
  mediaSampleHash,
  type MediaIdentityCheck,
} from "./bundle/mediaIdentity";
import { ZipError, ZipReader, type ZipEntry } from "./bundle/zipReader";
import { BlobZipSink, ZipWriter, type ZipSink } from "./bundle/zipWriter";
import { detectMediaKind } from "./media";
import { sourceHintFor } from "./nativeMedia";
import {
  classifySaveError,
  getProject,
  getProjectMeta,
  getStorageUsage,
  putProject,
  type ProjectRecord,
} from "./projects";
import type { RescriptDesktopBundle } from "@/types/rescript-desktop";

export { BundleError, isBundleError, type BundleErrorCode } from "./bundle/errors";
export {
  BUNDLE_EXTENSION,
  BUNDLE_SCHEMA_VERSION,
  type BundleManifest,
} from "./bundle/manifest";
export type { MediaIdentityCheck } from "./bundle/mediaIdentity";

/** `accept` for a file input that picks bundles. */
export const BUNDLE_ACCEPT = `${BUNDLE_EXTENSION},${BUNDLE_MIME_TYPE}`;

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "unknown";

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

/**
 * Where an export or import is:
 * - export: "preparing" → "writing" (media, with ratio) → "finishing"
 * - import: "reading" → "verifying" (media checksum, with ratio) → "saving"
 */
export type BundlePhase = "preparing" | "writing" | "finishing" | "reading" | "verifying" | "saving";

export interface BundleProgress {
  phase: BundlePhase;
  /** 0–1, or null when there's no meaningful ratio. */
  ratio: number | null;
}

type ProgressCallback = (progress: BundleProgress) => void;

/** Progress reports at most every ~1% so a fast disk doesn't flood React. */
function byteProgress(phase: BundlePhase, total: number, onProgress?: ProgressCallback) {
  let last = -1;
  return (done: number) => {
    if (!onProgress) return;
    const ratio = total > 0 ? Math.min(1, done / total) : 1;
    if (ratio !== 1 && ratio - last < 0.01) return;
    last = ratio;
    onProgress({ phase, ratio });
  };
}

function toBundleError(err: unknown): BundleError {
  if (isBundleError(err)) return err;
  if (err instanceof ZipError) {
    switch (err.code) {
      case "not-zip":
        return new BundleError("not-a-bundle", err.message);
      case "unsupported":
        return new BundleError("unsupported-zip", err.message);
      case "too-large":
        return new BundleError("too-large", err.message);
      default:
        return new BundleError("corrupt", err.message);
    }
  }
  if (err instanceof DOMException && err.name === "AbortError") {
    return new BundleError("cancelled", "Cancelled.");
  }
  if (err instanceof DOMException && err.name === "NotReadableError") {
    // The picked file changed or went away while it was being read.
    return new BundleError("corrupt", err.message);
  }
  return new BundleError("failed", err instanceof Error ? err.message : String(err));
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Where an export's bytes go: a download on the web, a file on desktop. */
export interface BundleTarget {
  /** Choose where to save (may show a dialog). Null when the user cancelled. */
  open(suggestedName: string): Promise<{ fileName: string } | null>;
  readonly sink: ZipSink;
  /** Stream the project's media into the sink; resolve its CRC-32. */
  writeMedia(
    project: ExportSource,
    onBytes: (done: number) => void,
    signal?: AbortSignal
  ): Promise<number>;
  /** The archive is complete: deliver it. */
  commit(): Promise<{ fileName: string; size: number; savedId?: string }>;
  /** Give up: discard whatever was written. Safe to call more than once. */
  abort(): Promise<void>;
}

/** What an export reads: a stored project, or the editor's open one. */
export type ExportSource = ManifestSource & {
  media: Blob;
  mediaType: string;
  sourcePath?: string;
  sourceSize?: number;
  sourceMtime?: number;
};

export interface ExportBundleOptions {
  /** Put the media in the bundle (self-contained, large) or not (small; relink on import). */
  includeMedia: boolean;
  onProgress?: ProgressCallback;
  /** Abort to cancel; the result is then `{ status: "cancelled" }`. */
  signal?: AbortSignal;
  /** Title for the desktop Save dialog (localized by the caller). */
  dialogTitle?: string;
  /** Where to write; defaults to the desktop writer or a browser download. */
  target?: BundleTarget;
}

export type ExportBundleResult =
  | {
      status: "saved";
      /** Name of the file written (desktop) or offered for download (web). */
      fileName: string;
      size: number;
      /** Desktop only: pass to {@link revealProjectBundle}. */
      savedId?: string;
    }
  | { status: "cancelled" };

/** "Interview.mp4" → "Interview.rescript". */
export function bundleFileName(projectName: string): string {
  const base = projectName.replace(/\.[A-Za-z0-9]{1,5}$/, "").trim() || "Project";
  return `${base}${BUNDLE_EXTENSION}`;
}

/** A browser download of the finished archive, built from Blob references (no copy of the media). */
export function createDownloadTarget(
  deliver: (blob: Blob, fileName: string) => void = downloadBlob
): BundleTarget {
  const sink = new BlobZipSink();
  let fileName = "";
  return {
    sink,
    async open(suggestedName) {
      fileName = suggestedName;
      return { fileName };
    },
    async writeMedia(project, onBytes, signal) {
      // One read pass for the checksum; the bytes themselves stay in the Blob.
      const crc = await crc32Blob(project.media, { onBytes, signal });
      sink.appendBlob(project.media);
      return crc;
    },
    async commit() {
      const blob = sink.toBlob(BUNDLE_MIME_TYPE);
      deliver(blob, fileName);
      return { fileName, size: blob.size };
    },
    async abort() {},
  };
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // The download has resolved the URL long before this.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function bundleFail(res: { code: string; detail?: string }): never {
  if (res.code === "cancelled") throw new BundleError("cancelled", "Cancelled.");
  if (res.code === "no-space") throw new BundleError("no-space", res.detail ?? "Disk full.");
  throw new BundleError("failed", res.detail ?? res.code);
}

/** The desktop writer: a Save dialog, then the main process writes the file. */
export function createDesktopTarget(bridge: RescriptDesktopBundle, dialogTitle: string): BundleTarget {
  let writeId: string | null = null;
  let fileName = "";
  let ended = false;
  const id = () => {
    if (!writeId || ended) throw new BundleError("cancelled", "Bundle write closed.");
    return writeId;
  };
  return {
    async open(suggestedName) {
      const res = await bridge.begin(suggestedName, dialogTitle);
      if (!res.ok) {
        if (res.code === "cancelled") return null;
        bundleFail(res);
      }
      writeId = res.writeId;
      fileName = res.name;
      return { fileName };
    },
    sink: {
      async write(bytes) {
        const res = await bridge.write(id(), bytes);
        if (!res.ok) bundleFail(res);
      },
      async patch(offset, bytes) {
        const res = await bridge.patch(id(), offset, bytes);
        if (!res.ok) bundleFail(res);
      },
    },
    async writeMedia(project, onBytes, signal) {
      signal?.throwIfAborted();
      const size = project.media.size;
      // The original still on disk, unchanged: copy it file to file in the
      // main process, no IPC for the bytes. Otherwise stream the stored copy.
      const media = window.rescriptDesktop?.media;
      if (media && project.sourcePath && project.sourceSize === size) {
        const reg = await media.registerPath(project.sourcePath, size, project.sourceMtime ?? null);
        if (reg.ok) {
          try {
            const res = await bridge.writeMedia(id(), reg.mediaId, size, onBytes);
            if (!res.ok) bundleFail(res);
            return res.crc;
          } finally {
            void media.releaseMedia(reg.mediaId);
          }
        }
      }
      const file =
        project.media instanceof File
          ? project.media
          : new File([project.media], project.name, { type: project.mediaType });
      const res = await bridge.writeFile(id(), file, onBytes);
      if (!res.ok) bundleFail(res);
      return res.crc;
    },
    async commit() {
      const res = await bridge.end(id(), true);
      ended = true;
      if (!res.ok) bundleFail(res);
      return { fileName: res.name, size: res.size, savedId: res.savedId };
    },
    async abort() {
      if (!writeId || ended) return;
      ended = true;
      await bridge.end(writeId, false).catch(() => undefined);
    },
  };
}

function defaultTarget(dialogTitle: string): BundleTarget {
  const bridge = typeof window === "undefined" ? undefined : window.rescriptDesktop?.bundle;
  return bridge ? createDesktopTarget(bridge, dialogTitle) : createDownloadTarget();
}

/** Write `source` as a bundle to `options.target` (or the default target). */
export async function exportBundle(
  source: ExportSource,
  options: ExportBundleOptions
): Promise<ExportBundleResult> {
  const { includeMedia, onProgress, signal } = options;
  onProgress?.({ phase: "preparing", ratio: null });
  if (signal?.aborted) return { status: "cancelled" };
  const target = options.target ?? defaultTarget(options.dialogTitle ?? "");
  const opened = await target.open(bundleFileName(source.name));
  if (!opened) return { status: "cancelled" };

  const onAbort = () => void target.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const sampleHash = await mediaSampleHash(source.media);
    const manifest = buildManifest(
      { ...source, media: { type: source.mediaType || source.media.type, size: source.media.size } },
      { includeMedia, sampleHash, appVersion: APP_VERSION }
    );
    const writer = new ZipWriter(target.sink);
    await writer.addBytes(MANIFEST_PATH, JSON.stringify(manifest));
    if (includeMedia && manifest.media.path) {
      const total = source.media.size;
      const report = byteProgress("writing", total, onProgress);
      report(0);
      await writer.addEntry(manifest.media.path, total, () =>
        target.writeMedia(source, report, signal)
      );
    }
    signal?.throwIfAborted();
    onProgress?.({ phase: "finishing", ratio: null });
    await writer.finish();
    signal?.throwIfAborted();
    const saved = await target.commit();
    return { status: "saved", ...saved };
  } catch (err) {
    await target.abort();
    if (signal?.aborted) return { status: "cancelled" };
    const error = toBundleError(err);
    if (error.code === "cancelled") return { status: "cancelled" };
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Export a saved project (from the library). Throws {@link BundleError}
 * ("project-missing", "no-space", "failed"); a dismissed Save dialog or an
 * aborted signal resolves `{ status: "cancelled" }`.
 */
export async function exportProjectBundle(
  projectId: string,
  options: ExportBundleOptions
): Promise<ExportBundleResult> {
  options.onProgress?.({ phase: "preparing", ratio: null });
  const record = await getProject(projectId);
  if (!record) throw new BundleError("project-missing", "That project is no longer saved.");
  return exportBundle(record, options);
}

/** The editor's state, as needed to export the open project. */
export interface OpenProjectState {
  projectId: string | null;
  videoFile: File | null;
  mediaKind: ProjectRecord["mediaKind"] | null;
  duration: number;
  source: ProjectRecord["source"];
  transcriptLanguage: ProjectRecord["transcriptLanguage"];
  showDeleted: boolean;
  words: ProjectRecord["words"];
  manualCuts: NonNullable<ProjectRecord["manualCuts"]>;
  sceneBoundaries: NonNullable<ProjectRecord["sceneBoundaries"]>;
  speakers: NonNullable<ProjectRecord["speakers"]>;
}

/**
 * Export the project open in the editor, as it is on screen — including edits
 * whose save failed. Save it first (`saveCurrentProject`) so the library
 * matches. Created date and thumbnail come from the library when it's saved.
 */
export async function exportOpenProjectBundle(
  state: OpenProjectState,
  options: ExportBundleOptions
): Promise<ExportBundleResult> {
  const { videoFile, mediaKind } = state;
  if (!videoFile || !mediaKind) {
    throw new BundleError("project-missing", "No project is open.");
  }
  const meta = state.projectId ? await getProjectMeta(state.projectId).catch(() => null) : null;
  const hint = sourceHintFor(videoFile);
  const now = Date.now();
  return exportBundle(
    {
      name: videoFile.name,
      mediaKind,
      duration: state.duration,
      source: state.source,
      transcriptLanguage: state.transcriptLanguage,
      createdAt: meta?.createdAt ?? now,
      updatedAt: now,
      showDeleted: state.showDeleted,
      words: state.words,
      manualCuts: state.manualCuts,
      sceneBoundaries: state.sceneBoundaries,
      speakers: state.speakers,
      thumbnail: meta?.thumbnail,
      media: videoFile,
      mediaType: videoFile.type,
      ...(hint ? { sourcePath: hint.path, sourceSize: hint.size, sourceMtime: hint.mtime } : {}),
    },
    options
  );
}

/** Rough sizes of the two export choices, for the UI to show before exporting. */
export interface BundleSizes {
  /** Bytes of a "project only" bundle. */
  projectOnly: number;
  /** Bytes of a bundle with the media. */
  withMedia: number;
}

/** {@link BundleSizes} for a source (exact up to a few dozen bytes). */
export function bundleSizes(source: ExportSource): BundleSizes {
  const manifest = buildManifest(
    { ...source, media: { type: source.mediaType, size: source.media.size } },
    // A placeholder hash so the estimate includes its length.
    { includeMedia: true, sampleHash: `sha256:${"0".repeat(64)}`, appVersion: APP_VERSION }
  );
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest)).length;
  const pathBytes = new TextEncoder().encode(manifest.media.path ?? "").length;
  // Local header + central record + end record for the manifest; another pair
  // (with ZIP64 fields if large) for the media.
  const overhead = 30 + 46 + 22 + 2 * MANIFEST_PATH.length;
  const mediaOverhead = 30 + 46 + 2 * pathBytes + (source.media.size >= 0xffffffff ? 40 + 76 : 0);
  return {
    projectOnly: manifestBytes + overhead,
    withMedia: manifestBytes + overhead + source.media.size + mediaOverhead,
  };
}

/** {@link BundleSizes} for a saved project, or null if it no longer exists. */
export async function getProjectBundleSizes(projectId: string): Promise<BundleSizes | null> {
  const record = await getProject(projectId);
  return record ? bundleSizes(record) : null;
}

/** Desktop: show a saved bundle in Finder / the file manager. */
export async function revealProjectBundle(savedId: string): Promise<boolean> {
  const res = await window.rescriptDesktop?.bundle?.reveal(savedId);
  return res?.ok === true;
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/** Whether a dropped / picked file looks like a bundle (by name; contents are checked on open). */
export function isProjectBundleFile(file: { name: string; type?: string }): boolean {
  return file.name.toLowerCase().endsWith(BUNDLE_EXTENSION) || file.type === BUNDLE_MIME_TYPE;
}

/** A bundle that has been opened and validated, ready to import. */
export interface OpenedBundle {
  manifest: BundleManifest;
  /**
   * The media inside the bundle — a slice of the bundle file, not read yet — or
   * null for a project-only bundle (the user relinks it; see
   * {@link checkRelinkMedia}).
   */
  media: File | null;
  /** Size of the bundle file in bytes. */
  size: number;
  /** @internal Checks the bundled media's checksum. */
  readonly verifyMedia: (opts: {
    onBytes?: (done: number) => void;
    signal?: AbortSignal;
  }) => Promise<void>;
}

/**
 * Open and validate a bundle: reads its ZIP directory and manifest only (a
 * few kB, however large the media). Throws {@link BundleError}: "not-a-bundle",
 * "corrupt", "unsupported-zip", "too-large", "invalid-manifest",
 * "newer-version" (`detail.version`), "unsupported-version", "media-missing".
 */
export async function openProjectBundle(file: Blob): Promise<OpenedBundle> {
  try {
    const zip = await ZipReader.open(file);
    const manifestEntry = zip.get(MANIFEST_PATH);
    if (!manifestEntry) throw new BundleError("not-a-bundle", "No manifest.json in the archive.");
    if (manifestEntry.size > MANIFEST_LIMITS.bytes) {
      throw new BundleError("too-large", "manifest.json is too large.");
    }
    const bytes = await zip.bytes(manifestEntry, MANIFEST_LIMITS.bytes);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new BundleError("invalid-manifest", "manifest.json is not UTF-8.");
    }
    const manifest = parseManifest(text);

    let media: File | null = null;
    let mediaEntry: ZipEntry | null = null;
    if (manifest.media.included && manifest.media.path) {
      mediaEntry = zip.get(manifest.media.path) ?? null;
      if (!mediaEntry || mediaEntry.size !== manifest.media.size) {
        throw new BundleError("media-missing", "The bundled media is missing or the wrong size.");
      }
      const slice = await zip.blob(mediaEntry, manifest.media.type);
      media = new File([slice], manifest.media.name, {
        type: manifest.media.type,
        lastModified: manifest.project.updatedAt,
      });
    }
    const entry = mediaEntry;
    return {
      manifest,
      media,
      size: file.size,
      verifyMedia: async ({ onBytes, signal }) => {
        if (!entry) return;
        try {
          await zip.verify(entry, { onBytes, signal });
        } catch (err) {
          throw toBundleError(err);
        }
      },
    };
  } catch (err) {
    throw toBundleError(err);
  }
}

/**
 * For a project-only bundle: is `file` the media the project was made from?
 * Compares name, size, duration and (when the bundle has one) a sample hash.
 * The UI warns on "mismatch" and may still let the user go ahead.
 */
export function checkRelinkMedia(
  bundle: OpenedBundle,
  file: File,
  probeDuration?: (file: File) => Promise<number | null>
): Promise<MediaIdentityCheck> {
  const { manifest } = bundle;
  return checkMediaIdentity(
    {
      name: manifest.media.name,
      size: manifest.media.size,
      duration: manifest.project.duration,
      ...(manifest.media.sampleHash ? { sampleHash: manifest.media.sampleHash } : {}),
    },
    file,
    probeDuration ? { probeDuration } : {}
  );
}

export interface ImportBundleOptions {
  /** The media to relink, for a project-only bundle (ignored when the bundle has media). */
  media?: File;
  onProgress?: ProgressCallback;
  signal?: AbortSignal;
  /** Check the bundled media's checksum before saving (default true). */
  verify?: boolean;
}

/**
 * Save an opened bundle as a new project in the library (never overwriting
 * one) and resolve its id — open it with `openProjectHere`. Throws
 * {@link BundleError}: "media-required", "media-unsupported", "corrupt" (failed
 * checksum), "storage-full", "cancelled", "failed".
 */
export async function importProjectBundle(
  bundle: OpenedBundle,
  options: ImportBundleOptions = {}
): Promise<{ projectId: string; name: string }> {
  const { onProgress, signal, verify = true } = options;
  const { manifest } = bundle;
  const project = manifest.project;
  try {
    let media: File;
    let hint: ReturnType<typeof sourceHintFor> = null;
    if (bundle.media) {
      media = bundle.media;
      if (verify) {
        const report = byteProgress("verifying", media.size, onProgress);
        report(0);
        await bundle.verifyMedia({ onBytes: report, signal });
      }
    } else {
      if (!options.media) {
        throw new BundleError("media-required", "Pick the project's media to relink it.");
      }
      media = options.media;
      if (!detectMediaKind(media)) {
        throw new BundleError("media-unsupported", "That file isn't video or audio.");
      }
      // Desktop: a picked file's path, so the media engine reads it in place.
      hint = sourceHintFor(media);
    }
    signal?.throwIfAborted();

    const usage = await getStorageUsage();
    if (usage && usage.usage + media.size > usage.quota) {
      throw new BundleError("storage-full", "Not enough storage for this project.");
    }

    onProgress?.({ phase: "saving", ratio: null });
    let projectId: string;
    try {
      projectId = await putProject({
        name: project.name,
        mediaKind: project.mediaKind,
        duration: project.duration,
        source: project.source,
        transcriptLanguage: project.transcriptLanguage,
        words: project.words,
        showDeleted: project.showDeleted,
        manualCuts: project.manualCuts,
        sceneBoundaries: project.sceneBoundaries,
        speakers: project.speakers,
        media,
        mediaType: media.type || manifest.media.type,
        createdAt: project.createdAt,
        ...(project.thumbnail ? { thumbnail: project.thumbnail } : {}),
        ...(hint && hint.size === media.size
          ? { sourcePath: hint.path, sourceSize: hint.size, sourceMtime: hint.mtime }
          : {}),
      });
    } catch (err) {
      if (classifySaveError(err) === "quota") {
        throw new BundleError("storage-full", "Storage is full.");
      }
      throw err;
    }
    return { projectId, name: project.name };
  } catch (err) {
    if (signal?.aborted) throw new BundleError("cancelled", "Cancelled.");
    throw toBundleError(err);
  }
}

/**
 * Open a hidden file picker for bundles and call `onPick` with the choice.
 * Must run inside a user gesture (a click, or the desktop menu's
 * executeJavaScript with user activation).
 */
export function pickProjectBundle(onPick: (file: File) => void): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = BUNDLE_ACCEPT;
  input.style.display = "none";
  input.addEventListener(
    "change",
    () => {
      const file = input.files?.[0];
      input.remove();
      if (file) onPick(file);
    },
    { once: true }
  );
  input.addEventListener("cancel", () => input.remove(), { once: true });
  document.body.appendChild(input);
  input.click();
}
