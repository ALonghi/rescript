import {
  app,
  autoUpdater as nativeUpdater,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  screen,
  shell,
  net,
  session,
  type WebContents,
} from "electron";
import { join, normalize, extname } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { initMainSentry, setMainTelemetryEnabled } from "./sentry";
import { initAutoUpdater } from "./updater";
import { registerMediaIpc } from "./media";
import { registerBundleIpc } from "./bundle";
import {
  buildAppMenu,
  setRecentProjects,
  type MenuCommand,
  type RecentProject,
} from "./menu";
import {
  desktopText,
  isDesktopLocale,
  resolveDesktopLocale,
  setDesktopLocale,
} from "./locale";
import { createFlushRequests, createQuitFlush } from "./quitFlush";
import { confineToApp, installIpcSenderCheck } from "./security";

const isDev = !app.isPackaged;
const DEV_SERVER_URL = process.env.ELECTRON_START_URL ?? "http://localhost:3000";
const isMac = process.platform === "darwin";
/** The pages allowed to navigate the window and to talk to the main process. */
const APP_ORIGINS = { devServerUrl: isDev ? DEV_SERVER_URL : null };

type WindowMode = "compact" | "expanded";

/** The shell has two resting sizes: a smaller window for the projects home
 *  screen, and a roomy one once the editor (transcript + preview + timeline)
 *  takes over. */
const WINDOW_SIZES: Record<WindowMode, { width: number; height: number }> = {
  compact: { width: 860, height: 640 },
  expanded: { width: 1080, height: 740 },
};
const MIN_SIZE = { width: 560, height: 400 };

/** How far each new window is offset from the one it was opened from. */
const CASCADE_OFFSET = 28;

const APP_TITLE = "Rescript";

/** Height of the in-page drag strip (`h-12`), used to centre the traffic lights. */
const TITLE_BAR_HEIGHT = 48;
/** macOS traffic light buttons are 12px tall. */
const TRAFFIC_LIGHT_HEIGHT = 12;

/** MIME types for the custom app:// protocol that serves the Next static export. */
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

// At module scope, before `app.whenReady()`: a crash while registering the
// protocol or resolving the static root happens before any window exists, and
// those are precisely the failures nothing else can report.
//
// This must also come *before* our own registerSchemesAsPrivileged call below.
// Electron's registerSchemesAsPrivileged replaces the scheme list rather than
// appending to it, and Sentry registers its own `sentry-ipc` scheme during
// init, then proxies the function so *later* calls merge its scheme back in.
// Registering `app` first therefore gets it silently overwritten, and the
// renderer's fetch() of app:// URLs fails with `URL scheme "app" is not
// supported` — which is how ffmpeg.wasm's core fails to load.
initMainSentry();

// Register before app ready so the scheme can be privileged (fetch, workers,
// SharedArrayBuffer via COOP/COEP headers we attach below).
protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function staticRoot(): string {
  // Packaged: next export lives next to the compiled main process under
  // resources/app (asar) or we copy it beside electron-dist.
  return join(__dirname, "..", "out");
}

function resolveStaticPath(urlPath: string): string | null {
  const root = staticRoot();
  let pathname = decodeURIComponent(urlPath);
  if (pathname === "/" || pathname === "") pathname = "/index.html";
  // Strip leading slash and normalize; reject path escape attempts.
  const rel = normalize(pathname.replace(/^\/+/, ""));
  if (rel.startsWith("..")) return null;
  let filePath = join(root, rel);
  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    filePath = join(filePath, "index.html");
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
  return filePath;
}

function registerAppProtocol(): void {
  protocol.handle("app", async (request) => {
    const { pathname } = new URL(request.url);
    const filePath = resolveStaticPath(pathname);
    if (!filePath) {
      return new Response("Not found", { status: 404, statusText: "Not Found" });
    }
    const fileUrl = pathToFileURL(filePath).toString();
    const response = await net.fetch(fileUrl);
    const headers = new Headers(response.headers);
    // Enable SharedArrayBuffer for ffmpeg.wasm + onnxruntime (same as Next
    // headers() in next.config.ts for the non-export server).
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    // Never serve a stale asar/wasm body after an in-app update. Chromium can
    // cache net.fetch(file://) responses across quitAndInstall; a mixed set of
    // old ffmpeg-core + new JS is what made "add media" hang until a clean
    // install wiped the HTTP cache.
    headers.set("Cache-Control", "no-store");
    const type = MIME[extname(filePath).toLowerCase()];
    if (type) headers.set("Content-Type", type);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });
}

/**
 * Drop Chromium's HTTP / code caches when the app version changes.
 *
 * electron-updater replaces the asar but leaves userData (and the session
 * cache under it) alone. Without a bump check, a just-updated install can keep
 * serving last version's wasm/JS until the user wipes the app — which matches
 * "updater install hangs on add media; clean install of the same build works".
 * IndexedDB project saves and localStorage prefs live outside this cache and
 * are left alone.
 */
async function clearCachesIfUpdated(): Promise<void> {
  const markerPath = join(app.getPath("userData"), "cache-version");
  const version = app.getVersion();
  let previous = "";
  try {
    previous = readFileSync(markerPath, "utf8").trim();
  } catch {
    // First launch (or marker deleted) — still clear once so a partial update
    // recovery doesn't depend on the file already existing.
  }
  if (previous === version) return;
  try {
    await session.defaultSession.clearCache();
    // clearCodeCaches landed in Electron 24+; keep a soft check so older
    // shells still get the HTTP-cache wipe.
    const ses = session.defaultSession as Electron.Session & {
      clearCodeCaches?: (options: Record<string, never>) => Promise<void>;
    };
    if (typeof ses.clearCodeCaches === "function") {
      await ses.clearCodeCaches({});
    }
  } catch (err) {
    console.warn("Failed to clear session caches after update.", err);
  }
  try {
    writeFileSync(markerPath, version, "utf8");
  } catch (err) {
    console.warn("Failed to write cache-version marker.", err);
  }
}

/** Tracks each window's current mode so repeated requests are no-ops. */
const windowModes = new WeakMap<BrowserWindow, WindowMode>();

/** Renderers that have mounted and subscribed to menu commands. A freshly
 *  created (or reloading) window isn't listening yet, so its commands wait. */
const readyRenderers = new WeakSet<WebContents>();
const pendingCommands = new WeakMap<WebContents, MenuCommand[]>();

interface ActiveProject {
  id: string;
  name: string;
}

/** The project each window's renderer says it is editing (absent on the home
 *  screen). Keyed by webContents and cleared whenever the page navigates. */
const activeProjects = new WeakMap<WebContents, ActiveProject>();

/** A project the shell has asked a window to open but the renderer hasn't
 *  confirmed yet, so a second "open X" in the meantime doesn't open X twice.
 *  Dropped once the renderer reports X open, or says the open of X is settled
 *  (failed, declined, focused elsewhere), or after a grace period in case the
 *  page never got to it. Other reports don't drop it: leaving the current
 *  project first saves it, which can report a new id mid-open. */
const pendingProjects = new WeakMap<WebContents, { id: string; since: number }>();
const PENDING_PROJECT_TTL_MS = 30_000;

/** Most recently focused window, for menu commands and second launches when no
 *  window has focus (macOS keeps the menu bar with every window minimized). */
let lastFocusedWindow: BrowserWindow | null = null;

/** Windows past ready-to-show (an invisible one not in here is still loading). */
const shownWindows = new WeakSet<BrowserWindow>();

/** How long quitting waits for windows to save their projects. */
const QUIT_FLUSH_TIMEOUT_MS = 2_000;

/** Renderers that save on request (subscribed to "app:flush-before-quit"). A
 *  loading or reloading page isn't one, so a quit doesn't wait on it. */
const flushReadyRenderers = new WeakSet<WebContents>();
const flushRequests = createFlushRequests(QUIT_FLUSH_TIMEOUT_MS);

/** Holds the first quit until every window has saved (see ./quitFlush.ts). */
const quitFlush = createQuitFlush(
  () =>
    flushRequests.request(
      liveWindows()
        .map((win) => win.webContents)
        .filter((contents) => !contents.isDestroyed() && flushReadyRenderers.has(contents))
        .map((contents) => (id: number) => contents.send("app:flush-before-quit", id))
    ),
  () => app.quit(),
  confirmQuitUnsaved
);

/** Some window couldn't save its edits: quit anyway (true), or stay? */
function confirmQuitUnsaved(): boolean {
  const opts = {
    type: "warning" as const,
    buttons: [desktopText("quitAnyway"), desktopText("cancel")],
    defaultId: 1,
    cancelId: 1,
    message: desktopText("quitUnsavedMessage"),
    detail: desktopText("quitUnsavedDetail"),
  };
  const win = preferredWindow();
  const response = win
    ? dialog.showMessageBoxSync(win, opts)
    : dialog.showMessageBoxSync(opts);
  return response === 0;
}

function liveWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed());
}

function preferredWindow(): BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  if (lastFocusedWindow && !lastFocusedWindow.isDestroyed()) return lastFocusedWindow;
  return liveWindows()[0];
}

function focusWindow(win: BrowserWindow): void {
  if (win.isMinimized()) {
    win.restore();
  } else if (!win.isVisible()) {
    // Still loading: ready-to-show shows (and focuses) it; showing it now
    // would flash an empty frame. Otherwise it's hidden (⌘H) — bring it back.
    if (!shownWindows.has(win)) return;
    win.show();
  }
  win.focus();
}

function hasProject(contents: WebContents, projectId: string): boolean {
  if (activeProjects.get(contents)?.id === projectId) return true;
  const pending = pendingProjects.get(contents);
  return (
    pending !== undefined &&
    pending.id === projectId &&
    Date.now() - pending.since < PENDING_PROJECT_TTL_MS
  );
}

/** The window that has (or is about to have) `projectId` open, if any. */
function findProjectWindow(
  projectId: string,
  exclude?: WebContents
): BrowserWindow | undefined {
  return liveWindows().find(
    (win) => win.webContents !== exclude && hasProject(win.webContents, projectId)
  );
}

function windowTitle(project: ActiveProject | undefined): string {
  return project ? `${project.name} — ${APP_TITLE}` : APP_TITLE;
}

function setActiveProject(win: BrowserWindow, project: ActiveProject | null): void {
  const contents = win.webContents;
  if (project) {
    activeProjects.set(contents, project);
  } else {
    activeProjects.delete(contents);
  }
  // The project it was asked to open is open now. (An open that doesn't get
  // there is settled with "window:open-settled" instead.)
  if (project && pendingProjects.get(contents)?.id === project.id) {
    pendingProjects.delete(contents);
  }
  win.setTitle(windowTitle(project ?? undefined));
  // File › Export Project… follows whether the focused window has a project.
  refreshMenuIfChanged();
}

/** Whether the focused window has a project open, for File › Export Project…. */
function focusedWindowHasProject(): boolean {
  const win = preferredWindow();
  return win !== undefined && activeProjects.has(win.webContents);
}

let menuExportEnabled = false;

/** Rebuild the menu when the Export item's enabled state would change. */
function refreshMenuIfChanged(): void {
  const next = focusedWindowHasProject();
  if (next === menuExportEnabled) return;
  menuExportEnabled = next;
  buildAppMenu();
}

/** Validate an `{ id, name }` the renderer sent. Names become window titles,
 *  so control characters are stripped and the length is capped. */
function parseActiveProject(value: unknown): ActiveProject | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { id, name } = value as { id?: unknown; name?: unknown };
  if (typeof id !== "string" || id.length === 0 || id.length > 256) return undefined;
  if (typeof name !== "string") return undefined;
  const clean = name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
  return { id, name: clean || "Untitled" };
}

function isProjectId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function deliverMenuCommand(contents: WebContents, command: MenuCommand): void {
  if (command.type === "open-file" || command.type === "import-project") {
    // Chromium only opens a file chooser under user activation, which an IPC
    // message doesn't carry — the click() is silently dropped. executeJavaScript
    // can grant one, so the picker is driven that way instead.
    const picker =
      command.type === "open-file" ? "rescriptOpenFilePicker" : "rescriptOpenBundlePicker";
    void contents
      .executeJavaScript(`window.${picker}?.()`, true)
      .catch((err: unknown) => console.error("Failed to open the file picker.", err));
    return;
  }
  contents.send("menu:command", command);
}

function flushPendingCommands(contents: WebContents): void {
  const queued = pendingCommands.get(contents);
  pendingCommands.delete(contents);
  for (const command of queued ?? []) deliverMenuCommand(contents, command);
}

/** Deliver a command now if the renderer is listening, else queue it until it
 *  announces itself. */
function sendCommand(win: BrowserWindow, command: MenuCommand): void {
  const contents = win.webContents;
  if (command.type === "open-project") {
    pendingProjects.set(contents, { id: command.id, since: Date.now() });
  }
  if (readyRenderers.has(contents)) {
    deliverMenuCommand(contents, command);
    return;
  }
  const queued = pendingCommands.get(contents) ?? [];
  queued.push(command);
  pendingCommands.set(contents, queued);
}

/** Deliver a File-menu command, launching a window if the app is running
 *  window-less (macOS keeps the menu bar after the last window closes). A
 *  project that is already open somewhere is brought forward instead. */
function dispatchMenuCommand(command: MenuCommand): void {
  if (command.type === "open-project") {
    const existing = findProjectWindow(command.id);
    if (existing) {
      focusWindow(existing);
      return;
    }
  }
  const win = preferredWindow() ?? createWindow();
  // Every command acts on (or asks to confirm in) the window it lands in.
  if (!win.isFocused()) focusWindow(win);
  sendCommand(win, command);
}

/** Open another window, cascaded from `source`; with a project id, the new
 *  window opens it — unless some window already has it, which is focused. */
function openWindow(projectId: string | null, source?: BrowserWindow): BrowserWindow {
  if (projectId) {
    const existing = findProjectWindow(projectId);
    if (existing) {
      focusWindow(existing);
      return existing;
    }
  }
  const win = createWindow(source ?? preferredWindow());
  if (projectId) sendCommand(win, { type: "open-project", id: projectId });
  return win;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Resize a window to the given mode's resting size, keeping it centred on
 *  wherever the user left it rather than snapping to a corner. */
function applyWindowMode(win: BrowserWindow, mode: WindowMode): void {
  if (windowModes.get(win) === mode) return;
  windowModes.set(win, mode);
  // A maximized or full-screen window is already the size the user asked for.
  if (win.isFullScreen() || win.isMaximized()) return;

  const current = win.getBounds();
  const { workArea } = screen.getDisplayMatching(current);
  const width = Math.min(WINDOW_SIZES[mode].width, workArea.width);
  const height = Math.min(WINDOW_SIZES[mode].height, workArea.height);
  win.setBounds(
    {
      width,
      height,
      x: Math.round(
        clamp(
          current.x + (current.width - width) / 2,
          workArea.x,
          workArea.x + workArea.width - width
        )
      ),
      y: Math.round(
        clamp(
          current.y + (current.height - height) / 2,
          workArea.y,
          workArea.y + workArea.height - height
        )
      ),
    },
    true // animate (macOS)
  );
}

/** Set once the app is really terminating, so the close interception below
 *  doesn't swallow the quit. */
let quitting = false;

/** Where a new window goes: offset from `source` (centre to centre, so a
 *  window that later expands lands offset from an expanded source too), kept
 *  on the source's display. No source: let the OS centre it. */
function cascadeBounds(
  source: BrowserWindow | undefined
): { x: number; y: number; width: number; height: number } | { width: number; height: number } {
  const size = WINDOW_SIZES.compact;
  if (!source || source.isDestroyed()) return size;
  const from = source.getBounds();
  const { workArea } = screen.getDisplayMatching(from);
  const width = Math.min(size.width, workArea.width);
  const height = Math.min(size.height, workArea.height);
  return {
    width,
    height,
    x: Math.round(
      clamp(
        from.x + (from.width - width) / 2 + CASCADE_OFFSET,
        workArea.x,
        workArea.x + workArea.width - width
      )
    ),
    y: Math.round(
      clamp(
        from.y + (from.height - height) / 2 + CASCADE_OFFSET,
        workArea.y,
        workArea.y + workArea.height - height
      )
    ),
  };
}

function createWindow(cascadeFrom?: BrowserWindow): BrowserWindow {
  const win = new BrowserWindow({
    ...cascadeBounds(cascadeFrom),
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    // Light by default — appearance is a user preference in the renderer.
    backgroundColor: "#fafafa",
    title: APP_TITLE,
    show: false,
    // macOS: drop the native title bar and let the page's top bar / upload drag
    // strip move the window instead. Windows and Linux keep their native frame
    // — hiding it there would take the caption buttons with it.
    ...(isMac
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: {
            x: 16,
            y: Math.round((TITLE_BAR_HEIGHT - TRAFFIC_LIGHT_HEIGHT) / 2),
          },
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only uses the sandbox-safe `electron` modules
      // (contextBridge, ipcRenderer, webUtils), so the renderer can run in
      // Chromium's OS sandbox like any browser tab.
      sandbox: true,
    },
  });
  windowModes.set(win, "compact");

  const contents = win.webContents;

  win.once("ready-to-show", () => {
    shownWindows.add(win);
    win.show();
  });

  win.on("focus", () => {
    lastFocusedWindow = win;
  });
  win.on("closed", () => {
    if (lastFocusedWindow === win) lastFocusedWindow = null;
  });
  contents.once("destroyed", () => {
    activeProjects.delete(contents);
    pendingProjects.delete(contents);
    flushReadyRenderers.delete(contents);
  });

  // The shell owns the title (the open project's name, which macOS lists in the
  // Window menu); ignore the page's <title>.
  win.on("page-title-updated", (event) => event.preventDefault());

  // A reload tears down the listener the renderer registered; make it re-announce,
  // and forget the project until the new page reports one. Commands still queued
  // for a page that never got to run them are kept for the next one.
  contents.on("did-start-navigation", (event) => {
    if (event.isSameDocument || !event.isMainFrame) return;
    readyRenderers.delete(contents);
    flushReadyRenderers.delete(contents);
    activeProjects.delete(contents);
    if (!win.isDestroyed()) win.setTitle(APP_TITLE);
  });

  // Closing while the editor is open drops the project rather than the window:
  // the renderer returns to the upload screen and the shell shrinks back. The
  // next close (already on the upload screen) is a real close. Guarded on the
  // renderer being live, so an unresponsive page can still be closed.
  win.on("close", (event) => {
    if (quitting) return;
    if (windowModes.get(win) !== "expanded") return;
    if (!readyRenderers.has(win.webContents)) return;
    event.preventDefault();
    win.webContents.send("menu:command", { type: "close-project" } satisfies MenuCommand);
  });

  // The page pads its top bar for the traffic lights, which macOS hides in
  // full screen; tell it when that changes so the gap can collapse.
  const emitFullScreen = () => {
    if (!win.isDestroyed()) {
      win.webContents.send("window:full-screen-changed", win.isFullScreen());
    }
  };
  win.on("enter-full-screen", emitFullScreen);
  win.on("leave-full-screen", emitFullScreen);

  // No window.open, no navigating off the app; web links go to the OS browser.
  // eslint-disable-next-line no-restricted-syntax -- confineToApp only passes http(s) URLs
  confineToApp(win.webContents, APP_ORIGINS, (url) => void shell.openExternal(url));

  if (isDev) {
    void win.loadURL(DEV_SERVER_URL);
  } else {
    void win.loadURL("app://localhost/");
  }

  return win;
}

// Ensure a single instance — second launches focus the most recently used
// window (File › New Window is how to get another one).
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = preferredWindow();
    if (win) focusWindow(win);
    else if (app.isReady()) createWindow();
  });

  // Before any handler is registered (here or in ./media.ts): IPC from a frame
  // that isn't one of our pages is dropped.
  installIpcSenderCheck(ipcMain, APP_ORIGINS, (channel, url) => {
    console.warn(`Ignored IPC "${channel}" from an untrusted frame (${url ?? "gone"}).`);
  });

  ipcMain.on("window:set-mode", (event, mode: unknown) => {
    if (mode !== "compact" && mode !== "expanded") return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) applyWindowMode(win, mode);
  });
  ipcMain.handle(
    "window:is-full-screen",
    (event) => BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false
  );
  // The renderer owns the preference; this mirrors it so the next launch can gate
  // reporting before any window exists.
  ipcMain.on("telemetry:set-enabled", (_event, value: unknown) => {
    setMainTelemetryEnabled(value === true);
  });
  ipcMain.on("ui:set-locale", (_event, value: unknown) => {
    if (!isDesktopLocale(value)) return;
    setDesktopLocale(value);
    buildAppMenu();
  });
  // The saved projects live in the renderer's IndexedDB; it pushes a snapshot
  // whenever the list changes so the File menu can list them.
  ipcMain.on("menu:set-recents", (_event, value: unknown) => {
    if (!Array.isArray(value)) return;
    const recents: RecentProject[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue;
      const { id, name } = entry as { id?: unknown; name?: unknown };
      if (typeof id !== "string" || typeof name !== "string") continue;
      recents.push({ id, name });
    }
    setRecentProjects(recents);
  });
  // Which project a window is editing (null on the home screen): titles the
  // window and routes "open project X" to the window that already has X.
  ipcMain.on("window:set-project", (event, value: unknown) => {
    const project = parseActiveProject(value);
    if (project === undefined) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) setActiveProject(win, project);
  });
  // The renderer is done trying to open a project it was sent (opened, failed,
  // declined, or focused in another window): it's no longer about to have it.
  ipcMain.on("window:open-settled", (event, value: unknown) => {
    if (!isProjectId(value)) return;
    if (pendingProjects.get(event.sender)?.id === value) {
      pendingProjects.delete(event.sender);
    }
  });
  // Another window, optionally opening a project (or focusing the window that
  // already has it).
  ipcMain.on("window:open", (event, value: unknown) => {
    if (value !== null && value !== undefined && !isProjectId(value)) return;
    const source = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    openWindow(isProjectId(value) ? value : null, source);
  });
  // Resolves true when a window other than the caller has the project and was
  // brought forward; false tells the caller to open it itself.
  ipcMain.handle("window:focus-project", (event, value: unknown) => {
    if (!isProjectId(value)) return false;
    const win = findProjectWindow(value, event.sender);
    if (!win) return false;
    focusWindow(win);
    return true;
  });
  // The renderer announces itself once it is listening for menu commands; until
  // then anything the menu fired at a just-opened window is held.
  ipcMain.on("menu:renderer-ready", (event) => {
    readyRenderers.add(event.sender);
    flushPendingCommands(event.sender);
  });
  // Saving before quit: a renderer says it can, then answers each request.
  ipcMain.on("app:flush-ready", (event) => {
    flushReadyRenderers.add(event.sender);
  });
  ipcMain.on("app:flush-done", (_event, id: unknown, saved: unknown) => {
    flushRequests.answer(id, saved);
  });
  // The page stopped listening (unmounted); don't wait on it at quit.
  ipcMain.on("app:flush-unready", (event) => {
    flushReadyRenderers.delete(event.sender);
  });
  // Native ffmpeg for audio extraction and export (see ./media.ts).
  registerMediaIpc();
  // Writing project bundles (.rescript) to disk (see ./bundle.ts).
  registerBundleIpc();

  // The first quit (⌘Q, File › Quit, the last window closing elsewhere than
  // macOS) waits — at most QUIT_FLUSH_TIMEOUT_MS — for every window to save
  // its project, then resumes; after that, quitting goes straight through.
  app.on("before-quit", (event) => {
    if (!quitFlush.beforeQuit()) {
      event.preventDefault();
      return;
    }
    quitting = true;
  });
  // On macOS, quitAndInstall closes every window *before* before-quit fires;
  // without this an editor window would turn the close into "back to home"
  // and the update would never install. (The updater saves the windows' work
  // before it calls quitAndInstall, see initAutoUpdater below.)
  if (isMac) {
    nativeUpdater.on("before-quit-for-update", () => {
      quitting = true;
    });
  }

  app.whenReady().then(async () => {
    setDesktopLocale(resolveDesktopLocale(app.getLocale()));
    if (!isDev) {
      await clearCachesIfUpdated();
      registerAppProtocol();
    }
    buildAppMenu({
      dispatch: dispatchMenuCommand,
      newWindow: () => openWindow(null),
      canExportProject: focusedWindowHasProject,
    });
    app.on("browser-window-focus", refreshMenuIfChanged);
    createWindow();
    // Installing quits the app itself (and on macOS closes the windows before
    // before-quit can hold anything), so the windows save first.
    initAutoUpdater({ beforeInstall: quitFlush.flush });

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
