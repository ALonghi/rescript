import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import { crc32Update } from "../lib/bundle/crc32";

/** A DOM `File` handed over from the page (the electron tsconfig has no DOM lib). */
type PageFile = Parameters<typeof webUtils.getPathForFile>[0] & {
  readonly name: string;
  readonly size: number;
  readonly lastModified: number;
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> };
};

type MediaResult = { ok: boolean; code?: string; detail?: string; [key: string]: unknown };

/** Chunk size for copying a path-less File into the main process. */
const STAGE_CHUNK_BYTES = 16 * 1024 * 1024;

let nextJobId = 0;

/**
 * Native media engine (electron/media.ts). Everything is referred to by ids
 * the main process issues; the page never sends it a path or an argv.
 */
const media = {
  probe: (): Promise<MediaResult> => ipcRenderer.invoke("media:probe"),
  /** Disk path of a picked / dropped File, or "" for one built from a Blob. */
  pathForFile: (file: PageFile): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  registerPath: (path: string, size: number, mtime: number | null): Promise<MediaResult> =>
    ipcRenderer.invoke("media:register-path", path, size, mtime),
  /**
   * Copy a File that has no disk path (a project restored from IndexedDB)
   * into the main process's temp dir. Done here rather than in the page so
   * each chunk is cloned once (into IPC) instead of twice.
   */
  stageFile: async (
    file: PageFile,
    onProgress?: (ratio: number) => void
  ): Promise<MediaResult> => {
    const begin: MediaResult = await ipcRenderer.invoke("media:stage-begin", file.name, file.size);
    if (!begin.ok) return begin;
    const stageId = begin.stageId as string;
    try {
      for (let offset = 0; offset < file.size; offset += STAGE_CHUNK_BYTES) {
        const chunk = new Uint8Array(
          await file.slice(offset, offset + STAGE_CHUNK_BYTES).arrayBuffer()
        );
        const res: MediaResult = await ipcRenderer.invoke("media:stage-chunk", stageId, chunk);
        if (!res.ok) {
          await ipcRenderer.invoke("media:stage-end", stageId, false);
          return res;
        }
        onProgress?.(Math.min(1, (offset + chunk.byteLength) / Math.max(1, file.size)));
      }
    } catch (err) {
      await ipcRenderer.invoke("media:stage-end", stageId, false);
      return { ok: false, code: "failed", detail: err instanceof Error ? err.message : String(err) };
    }
    return ipcRenderer.invoke("media:stage-end", stageId, true);
  },
  releaseMedia: (mediaId: string): Promise<MediaResult> =>
    ipcRenderer.invoke("media:release", mediaId),
  extractAudio: (mediaId: string): Promise<MediaResult> =>
    ipcRenderer.invoke("media:extract-audio", mediaId),
  readPcm: (pcmId: string, offset: number, length: number): Promise<MediaResult> =>
    ipcRenderer.invoke("media:read-pcm", pcmId, offset, length),
  releasePcm: (pcmId: string): Promise<MediaResult> =>
    ipcRenderer.invoke("media:release-pcm", pcmId),
  /**
   * Render an export to a temp file. `onStart` receives the job id (for
   * `cancelExport`); progress arrives as a 0–1 ratio.
   */
  renderExport: async (
    mediaId: string,
    request: unknown,
    onProgress: (ratio: number) => void,
    onStart?: (jobId: string) => void
  ): Promise<MediaResult> => {
    const jobId = `${process.pid}-${++nextJobId}`;
    const listener = (_event: IpcRendererEvent, data: { jobId?: unknown; ratio?: unknown }) => {
      if (data?.jobId === jobId && typeof data.ratio === "number") onProgress(data.ratio);
    };
    ipcRenderer.on("export:progress", listener);
    onStart?.(jobId);
    try {
      return await ipcRenderer.invoke("export:render", jobId, mediaId, request);
    } finally {
      ipcRenderer.off("export:progress", listener);
    }
  },
  cancelExport: (jobId: string): Promise<MediaResult> =>
    ipcRenderer.invoke("export:cancel", jobId),
  saveExport: (outputId: string, defaultName: string, title: string): Promise<MediaResult> =>
    ipcRenderer.invoke("export:save", outputId, defaultName, title),
  revealExport: (outputId: string): Promise<MediaResult> =>
    ipcRenderer.invoke("export:reveal", outputId),
  discardExport: (outputId: string): Promise<MediaResult> =>
    ipcRenderer.invoke("export:discard", outputId),
};

/**
 * Project bundle writer (electron/bundle.ts). The page lays out the ZIP; the
 * main process writes it to the file picked in a Save dialog, referred to by
 * an opaque write id.
 */
const bundle = {
  begin: (defaultName: string, title: string): Promise<MediaResult> =>
    ipcRenderer.invoke("bundle:begin", defaultName, title),
  write: (writeId: string, bytes: Uint8Array): Promise<MediaResult> =>
    ipcRenderer.invoke("bundle:write", writeId, bytes),
  patch: (writeId: string, offset: number, bytes: Uint8Array): Promise<MediaResult> =>
    ipcRenderer.invoke("bundle:patch", writeId, offset, bytes),
  /**
   * Append a File that has no usable disk path (media restored from
   * IndexedDB), in chunks; resolves the CRC-32 of its bytes. Read here, like
   * `media.stageFile`, so each chunk is cloned once instead of twice.
   */
  writeFile: async (
    writeId: string,
    file: PageFile,
    onProgress?: (done: number) => void
  ): Promise<MediaResult> => {
    let crc = 0;
    try {
      for (let offset = 0; offset < file.size; offset += STAGE_CHUNK_BYTES) {
        const chunk = new Uint8Array(
          await file.slice(offset, offset + STAGE_CHUNK_BYTES).arrayBuffer()
        );
        crc = crc32Update(crc, chunk);
        const res: MediaResult = await ipcRenderer.invoke("bundle:write", writeId, chunk);
        if (!res.ok) return res;
        onProgress?.(Math.min(file.size, offset + chunk.byteLength));
      }
    } catch (err) {
      return { ok: false, code: "failed", detail: err instanceof Error ? err.message : String(err) };
    }
    return { ok: true, crc, size: file.size };
  },
  /** Append media registered with the media engine, copied file to file in the main process. */
  writeMedia: async (
    writeId: string,
    mediaId: string,
    size: number,
    onProgress?: (done: number) => void
  ): Promise<MediaResult> => {
    const listener = (_event: IpcRendererEvent, data: { writeId?: unknown; done?: unknown }) => {
      if (data?.writeId === writeId && typeof data.done === "number") onProgress?.(data.done);
    };
    ipcRenderer.on("bundle:progress", listener);
    try {
      return await ipcRenderer.invoke("bundle:write-media", writeId, mediaId, size);
    } finally {
      ipcRenderer.off("bundle:progress", listener);
    }
  },
  end: (writeId: string, commit: boolean): Promise<MediaResult> =>
    ipcRenderer.invoke("bundle:end", writeId, commit),
  reveal: (savedId: string): Promise<MediaResult> => ipcRenderer.invoke("bundle:reveal", savedId),
};

/**
 * Minimal bridge for the renderer. Rescript's UI is still a normal web
 * surface; we only expose host metadata so the page can adapt chrome / skip
 * the COI service worker (headers come from the app:// protocol instead),
 * plus the few window controls the page drives (sizing, title-bar state).
 */
contextBridge.exposeInMainWorld("rescriptDesktop", {
  platform: process.platform as NodeJS.Platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  /** Switch between the compact upload window and the full editor window. */
  setWindowMode: (mode: "compact" | "expanded") => {
    ipcRenderer.send("window:set-mode", mode);
  },
  /**
   * Mirror the renderer's telemetry opt-out into the main process, which can't
   * read localStorage but needs the preference to gate its own crash reporting.
   */
  setTelemetryEnabled: (enabled: boolean) => {
    ipcRenderer.send("telemetry:set-enabled", enabled);
  },
  /** Keep native menus and dialogs in sync with the renderer preference. */
  setUiLocale: (locale: string) => {
    ipcRenderer.send("ui:set-locale", locale);
  },
  /**
   * Publish the saved-project list (newest first) so the main process can draw
   * it under File › Recent Projects. Only id + name are sent.
   */
  setRecentProjects: (projects: Array<{ id: string; name: string }>) => {
    ipcRenderer.send(
      "menu:set-recents",
      projects.map(({ id, name }) => ({ id, name }))
    );
  },
  /** Name Edit › Undo and Redo after the steps they'd take (null: nothing to name). */
  setEditLabels: (labels: { undo: string | null; redo: string | null }) => {
    ipcRenderer.send("menu:edit-labels", { undo: labels.undo, redo: labels.redo });
  },
  /** Whether the editor has a project ready to edit, saved or not (the Clip menu acts on it). */
  setEditorReady: (ready: boolean) => {
    ipcRenderer.send("menu:editor-ready", ready === true);
  },
  /**
   * Report which project this window is editing (null on the home screen), so
   * the main process can title the window and route "open project X" to the
   * window that already has it.
   */
  setActiveProject: (project: { id: string; name: string } | null) => {
    ipcRenderer.send(
      "window:set-project",
      project ? { id: project.id, name: project.name } : null
    );
  },
  /** Done handling an "open project" command for `projectId`, however it went. */
  settleProjectOpen: (projectId: string) => {
    ipcRenderer.send("window:open-settled", projectId);
  },
  /** Open another app window; with a project id, that window opens it. */
  openWindow: (projectId?: string) => {
    ipcRenderer.send("window:open", typeof projectId === "string" ? projectId : null);
  },
  /** Focus another window that has this project open; false if none does. */
  focusProjectWindow: (projectId: string): Promise<boolean> =>
    ipcRenderer.invoke("window:focus-project", projectId),
  /** Subscribe to File-menu actions; returns an unsubscribe function. */
  onMenuCommand: (callback: (command: unknown) => void) => {
    const listener = (_event: IpcRendererEvent, command: unknown) => callback(command);
    ipcRenderer.on("menu:command", listener);
    // Tell the main process the page is listening, so commands fired at a
    // window that was opened *by* the menu aren't lost before mount.
    ipcRenderer.send("menu:renderer-ready");
    return () => {
      ipcRenderer.off("menu:command", listener);
    };
  },
  /**
   * Save when the app is about to quit: the main process sends a request,
   * `callback` writes the open project, and the answer lets the quit go on
   * (it stops waiting after a short timeout either way). `callback` resolving
   * false means the edits couldn't be saved, so the user is asked first.
   */
  onFlushBeforeQuit: (callback: () => Promise<unknown>) => {
    const listener = (_event: IpcRendererEvent, requestId: unknown) => {
      void Promise.resolve()
        .then(callback)
        .catch(() => undefined)
        .then((result) =>
          ipcRenderer.send("app:flush-done", requestId, result !== false)
        );
    };
    ipcRenderer.on("app:flush-before-quit", listener);
    // Only renderers that said they can save are waited for.
    ipcRenderer.send("app:flush-ready");
    return () => {
      ipcRenderer.off("app:flush-before-quit", listener);
      ipcRenderer.send("app:flush-unready");
    };
  },
  isFullScreen: (): Promise<boolean> => ipcRenderer.invoke("window:is-full-screen"),
  onFullScreenChange: (callback: (value: boolean) => void) => {
    const listener = (_event: IpcRendererEvent, value: boolean) => callback(value);
    ipcRenderer.on("window:full-screen-changed", listener);
    return () => {
      ipcRenderer.off("window:full-screen-changed", listener);
    };
  },
  media,
  bundle,
});
