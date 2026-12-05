import type { UiLocale } from "@/lib/i18n/locales";
import type { FrameRate } from "@/lib/exportArgs";
import type { ExportRequest } from "@/lib/exportRequest";

/** Resting sizes the Electron shell switches between. */
export type WindowMode = "compact" | "expanded";

/** Actions the native File menu delegates to the renderer over IPC. Opening the
 *  file picker isn't one of them — a file chooser needs user activation, so the
 *  main process calls `window.rescriptOpenFilePicker` instead. */
export type MenuCommand =
  | { type: "open-project"; id: string }
  /** File › Recent Projects › Delete All Projects…: confirm, then delete the whole library. */
  | { type: "delete-all-projects" }
  /** Leave the editor for the upload screen (an intercepted window close). */
  | { type: "close-project" }
  /** File › Show All Projects: save, then go back to the projects home screen. */
  | { type: "show-projects" }
  /** File › Export Project…: export the project open in this window as a .rescript bundle. */
  | { type: "export-project" }
  /** Clip › …: an edit at the playhead or on the selection (components/timeline/clipActions.ts). */
  | { type: "clip"; action: ClipMenuAction }
  /** Edit › Undo / Redo (lib/editMenu.ts). */
  | { type: "edit"; action: "undo" | "redo" };

/** The Clip menu's items, by what they do (mirrors electron/menu.ts). */
export type ClipMenuAction =
  | "split"
  | "add-pause"
  | "add-marker"
  | "trim-start"
  | "trim-end"
  | "mark-in"
  | "mark-out"
  | "select-clip"
  | "duplicate"
  | "move-to-start"
  | "copy-to-start"
  | "play-range"
  | "play-around"
  | "speed-0.5"
  | "speed-0.75"
  | "speed-1"
  | "speed-1.25"
  | "speed-1.5"
  | "speed-2"
  | "delete";

/** The key each Clip item's action is on in the editor, as an Electron accelerator. Mirrors electron/menu.ts. */
export type ClipShortcuts = Partial<Record<ClipMenuAction, string>>;

/**
 * Where a page's keys go: into a text field; into the editor's body, where
 * its bare-key shortcuts act; anywhere else. Mirrors electron/menu.ts.
 */
export type MenuFocus = "typing" | "editor" | "other";

/** What a window's page tells its menus (components/desktopMenuState.ts). Mirrors electron/menu.ts. */
export interface PageMenuState {
  focus: MenuFocus;
  /** The step Edit › Undo would take back, named; null when it would do nothing. */
  undo: string | null;
  /** The step Edit › Redo would take again, named; null when it would do nothing. */
  redo: string | null;
  /** The Clip items that would act now. */
  clip: ClipMenuAction[];
  /** The speed what the Clip items act on plays at, for Speed's tick; null when mixed or nothing would change. */
  speed: number | null;
  /** The key each Clip item is on in the editor. */
  keys: ClipShortcuts;
}

/** Why a native media call didn't succeed (mirrors `MediaFailure` in electron/media.ts). */
export type NativeMediaFailure =
  | "unavailable"
  | "failed"
  | "no-audio"
  | "cancelled"
  | "no-space"
  | "invalid";

export type NativeMediaResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; code: NativeMediaFailure; detail?: string };

/** Native ffmpeg in the Electron main process (electron/media.ts via preload). */
export interface RescriptDesktopMedia {
  /** Whether the bundled ffmpeg starts and has every encoder export needs. */
  probe: () => Promise<NativeMediaResult<{ version: string }>>;
  /** Disk path of a picked / dropped File; "" for one rebuilt from a Blob. */
  pathForFile: (file: File) => string;
  /** Use a file already on disk; fails unless its size (and mtime) still match. */
  registerPath: (
    path: string,
    size: number,
    mtime: number | null
  ) => Promise<NativeMediaResult<{ mediaId: string }>>;
  /** Copy a path-less File into the main process's temp dir. */
  stageFile: (
    file: File,
    onProgress?: (ratio: number) => void
  ) => Promise<NativeMediaResult<{ mediaId: string }>>;
  releaseMedia: (mediaId: string) => Promise<NativeMediaResult>;
  /**
   * `frameRate` is the video stream's rate, and `pictureEnd` where its picture
   * ends (lib/pictureEnd.ts), both also reported when there's no audio.
   */
  extractAudio: (
    mediaId: string
  ) => Promise<
    | {
        ok: true;
        pcmId: string;
        byteLength: number;
        frameRate: FrameRate | null;
        pictureEnd?: number | null;
        /** Per-channel scan (lib/audio/channelScan.ts); null when it couldn't be read. */
        channels?: unknown;
      }
    | { ok: false; code: NativeMediaFailure; detail?: string; frameRate?: FrameRate | null; pictureEnd?: number | null }
  >;
  readPcm: (
    pcmId: string,
    offset: number,
    length: number
  ) => Promise<NativeMediaResult<{ data: Uint8Array }>>;
  releasePcm: (pcmId: string) => Promise<NativeMediaResult>;
  renderExport: (
    mediaId: string,
    request: ExportRequest,
    onProgress: (ratio: number) => void,
    onStart?: (jobId: string) => void
  ) => Promise<
    NativeMediaResult<{
      outputId: string;
      size: number;
      /** VideoToolbox decoded / encoded the render that succeeded. */
      hardwareDecode: boolean;
      hardwareEncode: boolean;
      /** Set when a hardware attempt failed and software finished the job. */
      fallback?: string;
    }>
  >;
  cancelExport: (jobId: string) => Promise<NativeMediaResult>;
  /** Native Save dialog, then move the render there. `cancelled` if dismissed. */
  saveExport: (
    outputId: string,
    defaultName: string,
    title: string
  ) => Promise<NativeMediaResult<{ name: string }>>;
  revealExport: (outputId: string) => Promise<NativeMediaResult>;
  discardExport: (outputId: string) => Promise<NativeMediaResult>;
}

/** Why a bundle write didn't succeed (mirrors `Fail` in electron/bundle.ts). */
export type NativeBundleFailure = "invalid" | "cancelled" | "failed" | "no-space";

export type NativeBundleResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; code: NativeBundleFailure; detail?: string };

/** Writes .rescript bundles to disk from the main process (electron/bundle.ts via preload). */
export interface RescriptDesktopBundle {
  /** Native Save dialog, then open `<chosen>.partial` for writing. `cancelled` if dismissed. */
  begin: (
    defaultName: string,
    title: string
  ) => Promise<NativeBundleResult<{ writeId: string; name: string }>>;
  /** Append bytes (at most 64 MiB per call). */
  write: (writeId: string, bytes: Uint8Array) => Promise<NativeBundleResult>;
  /** Rewrite a few bytes already written (a header's CRC). */
  patch: (writeId: string, offset: number, bytes: Uint8Array) => Promise<NativeBundleResult>;
  /** Append a path-less File in chunks; resolves the CRC-32 of its bytes. */
  writeFile: (
    writeId: string,
    file: File,
    onProgress?: (done: number) => void
  ) => Promise<NativeBundleResult<{ crc: number; size: number }>>;
  /** Append media registered with the media engine (copied file to file); resolves its CRC-32. */
  writeMedia: (
    writeId: string,
    mediaId: string,
    size: number,
    onProgress?: (done: number) => void
  ) => Promise<NativeBundleResult<{ crc: number; size: number }>>;
  /** Commit (rename into place) or discard. */
  end: (
    writeId: string,
    commit: boolean
  ) => Promise<NativeBundleResult<{ savedId: string; name: string; size: number }>>;
  /** Show a committed bundle in the file manager. */
  reveal: (savedId: string) => Promise<NativeBundleResult>;
}

/** Desktop bridge exposed by electron/preload.ts when running inside Electron. */
export interface RescriptDesktop {
  platform: NodeJS.Platform;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
  /** Resize the shell: "compact" for the upload screen, "expanded" for the editor. */
  setWindowMode: (mode: WindowMode) => void;
  /** Mirror the telemetry opt-out to the main process, which gates its own reporting. */
  setTelemetryEnabled: (enabled: boolean) => void;
  /** Keep native menus and dialogs aligned with the resolved UI locale. */
  setUiLocale: (locale: UiLocale) => void;
  /** Publish the saved-project list (newest first) for File › Recent Projects. */
  setRecentProjects: (projects: Array<{ id: string; name: string }>) => void;
  /** Tell the menus what this page shows them (null: nothing; the shell forgets it). Older shells lack it. */
  setMenuState?: (state: PageMenuState | null) => void;
  /**
   * Tell the main process which project this window is editing (null on the
   * home screen). Used to title the window, list it in the Window menu, and
   * route "open project X" to the window that already has X open.
   */
  setActiveProject: (project: { id: string; name: string } | null) => void;
  /**
   * Done handling an "open project" command for `projectId` — opened, failed,
   * declined, or focused in another window — so the main process stops
   * treating this window as about to have it.
   */
  settleProjectOpen?: (projectId: string) => void;
  /** Open another app window; with a project id, that window opens the project. */
  openWindow: (projectId?: string) => void;
  /**
   * If another window already has this project open, focus it and resolve true.
   * Resolves false when no other window has it (the caller opens it itself).
   */
  focusProjectWindow: (projectId: string) => Promise<boolean>;
  /** Subscribe to File-menu actions; returns an unsubscribe function. */
  onMenuCommand: (callback: (command: MenuCommand) => void) => () => void;
  /**
   * Save when the app is about to quit: `callback` writes the open project,
   * and the main process waits for it (up to a short timeout) before closing
   * the window. Returns an unsubscribe function.
   */
  onFlushBeforeQuit: (callback: () => Promise<unknown>) => () => void;
  isFullScreen: () => Promise<boolean>;
  /** Subscribe to full-screen changes; returns an unsubscribe function. */
  onFullScreenChange: (callback: (value: boolean) => void) => () => void;
  /** Native media engine. Absent in desktop builds that predate it. */
  media?: RescriptDesktopMedia;
  /** Project bundle writer. Absent in desktop builds that predate it. */
  bundle?: RescriptDesktopBundle;
}

declare global {
  interface Window {
    rescriptDesktop?: RescriptDesktop;
    /** Opens the media picker. Set by the renderer, called by the main process
     *  through executeJavaScript so the dialog gets a user activation. */
    rescriptOpenFilePicker?: () => void;
    /** Opens the .rescript bundle picker (File › Import Project…), the same way. */
    rescriptOpenBundlePicker?: () => void;
  }
}

export {};
