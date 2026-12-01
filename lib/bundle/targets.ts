/**
 * Where an exported bundle goes, picked per platform by {@link createBundleTarget}:
 *
 * - **desktop**: the Electron main process writes the file chosen in a native
 *   Save dialog (electron/bundle.ts), copying media straight off disk when it can.
 * - **file-picker**: browsers with the File System Access API (Chromium) show
 *   their Save dialog, then the archive streams into a
 *   `FileSystemWritableFileStream` — written to a swap file and swapped into
 *   place on close, so a cancelled or failed export never leaves a partial file,
 *   and nothing is held in memory.
 * - **download**: everywhere else, the archive is a Blob assembled from
 *   references to the stored media (not a copy) and handed to the browser as
 *   a download.
 *
 * Opening a target shows its Save dialog, if it has one. A browser only shows
 * it during a user gesture, so callers open the target first thing in the
 * click handler ({@link chooseBundleDestination}) and pass it on; `open` is
 * idempotent, so the export's own call returns the same choice.
 */

import type { RescriptDesktopBundle } from "@/types/rescript-desktop";
import { BLOB_CHUNK_BYTES, crc32Blob, crc32Update } from "./crc32";
import { BundleError } from "./errors";
import { BUNDLE_EXTENSION, BUNDLE_MIME_TYPE, type ManifestSource } from "./manifest";
import { BlobZipSink, type ZipSink } from "./zipWriter";

/** What an export reads: a stored project, or the editor's open one. */
export type ExportSource = ManifestSource & {
  media: Blob;
  mediaType: string;
  sourcePath?: string;
  sourceSize?: number;
  sourceMtime?: number;
};

export type BundleTargetKind = "desktop" | "file-picker" | "download";

/** Where an export's bytes go. */
export interface BundleTarget {
  readonly kind: BundleTargetKind;
  /**
   * Choose where to save (shows a Save dialog for "desktop" and
   * "file-picker"). Null when the user cancelled. Idempotent: later calls
   * return the first call's answer.
   */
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

/** Memoize `open`, so a target opened early answers the export's own call the same way. */
function openOnce(
  open: (suggestedName: string) => Promise<{ fileName: string } | null>
): (suggestedName: string) => Promise<{ fileName: string } | null> {
  let pending: Promise<{ fileName: string } | null> | null = null;
  return (suggestedName) => (pending ??= open(suggestedName));
}

// ---------------------------------------------------------------------------
// Download (any browser)
// ---------------------------------------------------------------------------

/** A browser download of the finished archive, built from Blob references (no copy of the media). */
export function createDownloadTarget(
  deliver: (blob: Blob, fileName: string) => void = downloadBlob
): BundleTarget {
  const sink = new BlobZipSink();
  let fileName = "";
  return {
    kind: "download",
    sink,
    open: openOnce(async (suggestedName) => {
      fileName = suggestedName;
      return { fileName };
    }),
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

// ---------------------------------------------------------------------------
// File System Access (Chromium)
// ---------------------------------------------------------------------------

/** The slice of `window.showSaveFilePicker` used here (not in TypeScript's DOM lib yet). */
export type ShowSaveFilePicker = (options?: {
  suggestedName?: string;
  /** Remembers the last folder per id. */
  id?: string;
  startIn?: "desktop" | "documents" | "downloads";
  types?: Array<{ description?: string; accept: Record<string, string[]> }>;
}) => Promise<FileSystemFileHandle>;

/** The browser's Save dialog, if it has one usable here (secure context, top-level page). */
export function saveFilePicker(): ShowSaveFilePicker | null {
  if (typeof window === "undefined" || !window.isSecureContext) return null;
  const picker = (window as Window & { showSaveFilePicker?: ShowSaveFilePicker }).showSaveFilePicker;
  if (typeof picker !== "function") return null;
  // Cross-origin iframes throw on every call.
  try {
    if (window.self !== window.top) return null;
  } catch {
    return null;
  }
  return picker.bind(window);
}

/** The picker ran out of user activation (the click was too long ago): fall back to a download. */
class NeedsGestureError extends Error {}

/**
 * The browser's Save dialog, then a stream into the chosen file. Writes land
 * in a swap file until `commit` closes the stream; `abort` drops it.
 */
export function createFileSystemTarget(
  showSaveFilePicker: ShowSaveFilePicker,
  fileTypeDescription: string
): BundleTarget {
  let writable: FileSystemWritableFileStream | null = null;
  let handle: FileSystemFileHandle | null = null;
  /** The chosen file was empty when picked: created, or truncated, by the picker. */
  let emptyWhenPicked = false;
  let fileName = "";
  let length = 0;
  let closed = false;
  const stream = () => {
    if (!writable || closed) throw new BundleError("cancelled", "Bundle write closed.");
    return writable;
  };
  return {
    kind: "file-picker",
    open: openOnce(async (suggestedName) => {
      let picked: FileSystemFileHandle;
      try {
        picked = await showSaveFilePicker({
          suggestedName,
          id: "rescript-bundles",
          startIn: "documents",
          types: [
            { description: fileTypeDescription, accept: { [BUNDLE_MIME_TYPE]: [BUNDLE_EXTENSION] } },
          ],
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return null;
        if (err instanceof DOMException && err.name === "SecurityError") {
          throw new NeedsGestureError(err.message);
        }
        throw err;
      }
      handle = picked;
      // Chromium creates the chosen file on confirm (and may truncate one it
      // replaces). If it's empty now, it holds nothing worth keeping, so a
      // cancelled export removes it rather than leaving an empty .rescript.
      // A file that still has content is left as it was: the swap file the
      // writes went to is simply dropped.
      emptyWhenPicked = await picked.getFile().then(
        (file) => file.size === 0,
        () => false
      );
      writable = await picked.createWritable({ keepExistingData: false });
      fileName = picked.name;
      return { fileName };
    }),
    sink: {
      async write(bytes) {
        await stream().write(bytes as Uint8Array<ArrayBuffer>);
        length += bytes.length;
      },
      async patch(offset, bytes) {
        const s = stream();
        await s.write({ type: "write", position: offset, data: bytes as Uint8Array<ArrayBuffer> });
        // Writing at a position moves the cursor there; carry on at the end.
        await s.seek(length);
      },
    },
    async writeMedia(project, onBytes, signal) {
      // One pass: each chunk is checksummed and written, then dropped.
      const media = project.media;
      let crc = 0;
      for (let offset = 0; offset < media.size; offset += BLOB_CHUNK_BYTES) {
        signal?.throwIfAborted();
        const chunk = new Uint8Array(await media.slice(offset, offset + BLOB_CHUNK_BYTES).arrayBuffer());
        crc = crc32Update(crc, chunk);
        await stream().write(chunk);
        length += chunk.byteLength;
        onBytes(Math.min(media.size, offset + chunk.byteLength));
      }
      return crc;
    },
    async commit() {
      const s = stream();
      closed = true;
      await s.close();
      return { fileName, size: length };
    },
    async abort() {
      if (!writable || closed) return;
      closed = true;
      await writable.abort().catch(() => undefined);
      if (emptyWhenPicked) {
        // FileSystemHandle.remove() (Chromium); best-effort elsewhere.
        const removable = handle as (FileSystemFileHandle & { remove?: () => Promise<void> }) | null;
        await removable?.remove?.().catch(() => undefined);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Desktop (Electron)
// ---------------------------------------------------------------------------

function bundleFail(res: { code: string; detail?: string }): never {
  if (res.code === "cancelled") throw new BundleError("cancelled", "Cancelled.");
  if (res.code === "no-space") throw new BundleError("no-space", res.detail ?? "Disk full.");
  throw new BundleError("failed", res.detail ?? res.code);
}

/** The desktop writer: a native Save dialog, then the main process writes the file. */
export function createDesktopTarget(bridge: RescriptDesktopBundle, dialogTitle: string): BundleTarget {
  let writeId: string | null = null;
  let fileName = "";
  let ended = false;
  const id = () => {
    if (!writeId || ended) throw new BundleError("cancelled", "Bundle write closed.");
    return writeId;
  };
  return {
    kind: "desktop",
    open: openOnce(async (suggestedName) => {
      const res = await bridge.begin(suggestedName, dialogTitle);
      if (!res.ok) {
        if (res.code === "cancelled") return null;
        bundleFail(res);
      }
      writeId = res.writeId;
      fileName = res.name;
      return { fileName };
    }),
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
      const media = typeof window === "undefined" ? undefined : window.rescriptDesktop?.media;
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

// ---------------------------------------------------------------------------
// Choosing one
// ---------------------------------------------------------------------------

/** Localized labels the Save dialogs show. */
export interface BundleDialogLabels {
  /** Title of the desktop Save dialog. */
  title: string;
  /** File type name in the browser's Save dialog ("Rescript project"). */
  fileType: string;
}

/** The best target here: desktop, else the browser's Save dialog, else a download. */
export function createBundleTarget(labels: BundleDialogLabels): BundleTarget {
  const bridge = typeof window === "undefined" ? undefined : window.rescriptDesktop?.bundle;
  if (bridge) return createDesktopTarget(bridge, labels.title);
  const picker = saveFilePicker();
  return picker ? createFileSystemTarget(picker, labels.fileType) : createDownloadTarget();
}

/** Whether exporting here asks where to save (a Save dialog), rather than downloading. */
export function bundleExportAsksWhere(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.rescriptDesktop?.bundle) || saveFilePicker() !== null;
}

/**
 * Ask where to save `suggestedName`, and resolve a target opened there — or
 * null if the user cancelled. Call it first thing in the click handler: the
 * browser's Save dialog needs the click's user activation. If that has run
 * out anyway, this falls back to a download rather than failing.
 */
export async function chooseBundleDestination(
  suggestedName: string,
  labels: BundleDialogLabels
): Promise<BundleTarget | null> {
  const target = createBundleTarget(labels);
  try {
    return (await target.open(suggestedName)) ? target : null;
  } catch (err) {
    if (!(err instanceof NeedsGestureError)) throw err;
    const fallback = createDownloadTarget();
    await fallback.open(suggestedName);
    return fallback;
  }
}
