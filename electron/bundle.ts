/**
 * Desktop side of project bundle export (lib/projectBundle.ts): the renderer
 * lays out the ZIP, this module writes it to the file the user picks.
 *
 * Writing here rather than downloading a Blob from the page means a
 * multi-gigabyte bundle never has to pass through Chromium's download
 * machinery, and media whose original is still on disk is copied file to file
 * in the main process without crossing IPC at all.
 *
 * As in ./media.ts, the renderer never names a path: it gets an opaque write
 * id for the file chosen in the Save dialog, and refers to media by the ids
 * ./media.ts issued it. Bytes go to `<chosen>.partial` and are renamed into
 * place only when the renderer commits, so a cancelled or failed export never
 * leaves a truncated bundle under the real name.
 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import { randomUUID } from "node:crypto";
import { open, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { crc32Update } from "../lib/bundle/crc32";
import { ownedMediaPath } from "./media";

type Fail = { ok: false; code: "invalid" | "cancelled" | "failed" | "no-space"; detail?: string };

const EXTENSION = "rescript";
/** Largest chunk the renderer may append in one message. */
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
/** Header fix-ups are a few bytes (a CRC). */
const MAX_PATCH_BYTES = 64;
const COPY_CHUNK_BYTES = 8 * 1024 * 1024;

interface WriteEntry {
  handle: FileHandle;
  /** Where the bytes go until commit. */
  partialPath: string;
  /** Where they end up. */
  destPath: string;
  written: number;
  owner: number;
  /** Set by a cancel while a media copy is running. */
  aborted: boolean;
  /** A media copy in progress; writes wait for it. */
  busy: boolean;
}

const writes = new Map<string, WriteEntry>();
/** Bundles this session saved, by the id handed back on commit, for "Show in folder". */
const saved = new Map<string, { path: string; owner: number }>();
let lastBundleDir: string | null = null;

function ioFail(err: unknown): Fail {
  const code = (err as NodeJS.ErrnoException)?.code;
  return {
    ok: false,
    code: code === "ENOSPC" ? "no-space" : "failed",
    detail: err instanceof Error ? err.message : String(err),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Already gone.
  }
}

/** A file name the Save dialog can propose; never a path. */
function safeBundleName(name: unknown): string {
  const raw = typeof name === "string" ? basename(name) : "";
  const cleaned = raw.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").trim().slice(0, 200);
  const base = cleaned.replace(/\.rescript$/i, "") || "Project";
  return `${base}.${EXTENSION}`;
}

function owned(event: IpcMainInvokeEvent, id: unknown): WriteEntry | null {
  if (typeof id !== "string") return null;
  const entry = writes.get(id);
  return entry && entry.owner === event.sender.id ? entry : null;
}

async function discard(id: string): Promise<void> {
  const entry = writes.get(id);
  if (!entry) return;
  writes.delete(id);
  entry.aborted = true;
  await entry.handle.close().catch(() => {});
  await removeQuietly(entry.partialPath);
}

function watchOwner(contents: WebContents): void {
  const forget = () => {
    for (const [id, entry] of writes) if (entry.owner === contents.id) void discard(id);
  };
  contents.on("did-start-navigation", (event) => {
    if (!event.isSameDocument && event.isMainFrame) forget();
  });
  contents.on("render-process-gone", forget);
  contents.on("destroyed", forget);
}

export function registerBundleIpc(): void {
  app.on("web-contents-created", (_event, contents) => watchOwner(contents));
  app.on("will-quit", () => {
    for (const id of [...writes.keys()]) void discard(id);
  });

  /** Ask where to save a bundle; open it for writing. */
  ipcMain.handle("bundle:begin", async (event, defaultName: unknown, title: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    let defaultPath = join(lastBundleDir ?? app.getPath("documents"), safeBundleName(defaultName));
    let destPath: string;
    for (;;) {
      const options: Electron.SaveDialogOptions = {
        title: typeof title === "string" ? title.slice(0, 200) : undefined,
        defaultPath,
        filters: [{ name: "Rescript project", extensions: [EXTENSION] }],
      };
      const result = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) {
        return { ok: false, code: "cancelled" } satisfies Fail;
      }
      destPath = result.filePath;
      if (extname(destPath).toLowerCase() === `.${EXTENSION}`) break;
      // Linux dialogs don't always append the filter's extension. The dialog
      // only asked about replacing the name as typed, so if adding the
      // extension lands on an existing file, show the dialog again on that
      // name: confirming it there is what asks before replacing it.
      destPath += `.${EXTENSION}`;
      if (!(await exists(destPath))) break;
      defaultPath = destPath;
    }
    const partialPath = `${destPath}.${randomUUID().slice(0, 8)}.partial`;
    try {
      const handle = await open(partialPath, "wx");
      const writeId = randomUUID();
      writes.set(writeId, {
        handle,
        partialPath,
        destPath,
        written: 0,
        owner: event.sender.id,
        aborted: false,
        busy: false,
      });
      lastBundleDir = dirname(destPath);
      return { ok: true, writeId, name: basename(destPath) };
    } catch (err) {
      return ioFail(err);
    }
  });

  /** Append bytes (ZIP records, or a chunk of media read in the renderer). */
  ipcMain.handle("bundle:write", async (event, id: unknown, chunk: unknown) => {
    const entry = owned(event, id);
    if (!entry || entry.busy) return { ok: false, code: "invalid" } satisfies Fail;
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > MAX_CHUNK_BYTES) {
      return { ok: false, code: "invalid" } satisfies Fail;
    }
    try {
      await entry.handle.write(chunk, 0, chunk.byteLength, entry.written);
      entry.written += chunk.byteLength;
      return { ok: true };
    } catch (err) {
      return ioFail(err);
    }
  });

  /** Rewrite a few bytes already written (the CRC in a local header). */
  ipcMain.handle(
    "bundle:patch",
    async (event, id: unknown, offset: unknown, bytes: unknown) => {
      const entry = owned(event, id);
      if (!entry || entry.busy) return { ok: false, code: "invalid" } satisfies Fail;
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength > MAX_PATCH_BYTES ||
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset + bytes.byteLength > entry.written
      ) {
        return { ok: false, code: "invalid" } satisfies Fail;
      }
      try {
        await entry.handle.write(bytes, 0, bytes.byteLength, offset);
        return { ok: true };
      } catch (err) {
        return ioFail(err);
      }
    }
  );

  /**
   * Append a media file the renderer registered with ./media.ts, copied file
   * to file. `expectedSize` must match what's on disk (the renderer laid out
   * the ZIP header for that size). Resolves the CRC-32 of what was copied.
   * Progress goes out as "bundle:progress" { writeId, done }.
   */
  ipcMain.handle(
    "bundle:write-media",
    async (event, id: unknown, mediaId: unknown, expectedSize: unknown) => {
      const entry = owned(event, id);
      const path = ownedMediaPath(event.sender.id, mediaId);
      if (!entry || entry.busy || !path || typeof expectedSize !== "number") {
        return { ok: false, code: "invalid" } satisfies Fail;
      }
      entry.busy = true;
      let source: FileHandle | null = null;
      try {
        source = await open(path, "r");
        const info = await source.stat();
        if (!info.isFile() || info.size !== expectedSize) {
          return { ok: false, code: "invalid", detail: "media changed on disk" } satisfies Fail;
        }
        const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
        let crc = 0;
        let done = 0;
        while (done < expectedSize) {
          if (entry.aborted) return { ok: false, code: "cancelled" } satisfies Fail;
          const want = Math.min(COPY_CHUNK_BYTES, expectedSize - done);
          const { bytesRead } = await source.read(buffer, 0, want, done);
          if (bytesRead === 0) {
            return { ok: false, code: "invalid", detail: "media shrank on disk" } satisfies Fail;
          }
          const chunk = buffer.subarray(0, bytesRead);
          crc = crc32Update(crc, chunk);
          await entry.handle.write(chunk, 0, bytesRead, entry.written);
          entry.written += bytesRead;
          done += bytesRead;
          if (!event.sender.isDestroyed()) {
            event.sender.send("bundle:progress", { writeId: id, done });
          }
        }
        return { ok: true, crc, size: done };
      } catch (err) {
        return ioFail(err);
      } finally {
        entry.busy = false;
        await source?.close().catch(() => {});
      }
    }
  );

  /** Finish: commit renames the partial file into place; otherwise it's deleted. */
  ipcMain.handle("bundle:end", async (event, id: unknown, commit: unknown) => {
    const entry = owned(event, id);
    if (!entry) return { ok: false, code: "invalid" } satisfies Fail;
    if (commit !== true) {
      await discard(id as string);
      return { ok: false, code: "cancelled" } satisfies Fail;
    }
    if (entry.busy) return { ok: false, code: "invalid" } satisfies Fail;
    writes.delete(id as string);
    try {
      await entry.handle.sync().catch(() => {});
      await entry.handle.close();
      await rename(entry.partialPath, entry.destPath);
      const savedId = randomUUID();
      saved.set(savedId, { path: entry.destPath, owner: entry.owner });
      return { ok: true, savedId, name: basename(entry.destPath), size: entry.written };
    } catch (err) {
      await removeQuietly(entry.partialPath);
      return ioFail(err);
    }
  });

  /** Show a saved bundle in the file manager. */
  ipcMain.handle("bundle:reveal", async (event, savedId: unknown) => {
    const entry = typeof savedId === "string" ? saved.get(savedId) : undefined;
    if (!entry || entry.owner !== event.sender.id) {
      return { ok: false, code: "invalid" } satisfies Fail;
    }
    try {
      await stat(entry.path);
    } catch {
      return { ok: false, code: "invalid" } satisfies Fail;
    }
    shell.showItemInFolder(entry.path);
    return { ok: true };
  });
}
