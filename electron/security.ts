/**
 * The shell's trust boundary with the page: which URLs may leave the app, and
 * which frames may talk to the main process over IPC.
 *
 * No runtime import of "electron" here, so tests/electron-security-test.ts can
 * exercise it under plain Bun.
 */
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron";

/** Only web links go to the OS browser. Anything else (file:, smb:, custom
 *  app handlers, javascript:) could launch a local program or open a file. */
export function isSafeExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export interface AppOrigins {
  /** `next dev` is served from here in development; null when packaged. */
  devServerUrl: string | null;
}

/** Is `url` one of the app's own pages (app://localhost, or the dev server)? */
export function isAppUrl(url: string, { devServerUrl }: AppOrigins): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // Custom schemes have an opaque ("null") origin in WHATWG URL, so compare
  // the parts instead.
  if (parsed.protocol === "app:" && parsed.host === "localhost") return true;
  if (devServerUrl) {
    try {
      return parsed.origin === new URL(devServerUrl).origin;
    } catch {
      return false;
    }
  }
  return false;
}

/** The parts of a window's WebContents that decide where it can go. */
export type NavigableContents = {
  setWindowOpenHandler: WebContents["setWindowOpenHandler"];
  on(
    event: "will-navigate",
    listener: (event: { preventDefault(): void }, url: string) => void
  ): unknown;
};

/**
 * Keep a window on the app's own pages. Every `window.open` is denied: the page
 * never opens windows itself (new windows go through the "window:open" IPC),
 * and a child window would inherit the preload. Navigating anywhere else is
 * cancelled. Either way, an http(s) link goes to `openExternal` (the OS
 * browser); file:, custom schemes and the like go nowhere.
 */
export function confineToApp(
  contents: NavigableContents,
  origins: AppOrigins,
  openExternal: (url: string) => void
): void {
  const leave = (url: string) => {
    if (isSafeExternalUrl(url)) openExternal(url);
  };
  contents.setWindowOpenHandler(({ url }) => {
    if (!isAppUrl(url, origins)) leave(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (isAppUrl(url, origins)) return;
    event.preventDefault();
    leave(url);
  });
}

type SenderEvent = Pick<IpcMainEvent | IpcMainInvokeEvent, "senderFrame">;

/** The frame that sent an IPC message is still alive and showing one of our pages. */
export function isTrustedSender(event: SenderEvent, origins: AppOrigins): boolean {
  let url: string | undefined;
  try {
    // senderFrame is null once the frame navigated away or was destroyed, and
    // reading it on a disposed frame throws.
    url = event.senderFrame?.url;
  } catch {
    return false;
  }
  return typeof url === "string" && isAppUrl(url, origins);
}

type Listener = (event: IpcMainEvent, ...args: unknown[]) => void;
type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
type IpcSurface = Pick<
  IpcMain,
  "on" | "once" | "addListener" | "removeListener" | "off" | "handle" | "handleOnce"
>;

/**
 * Make every `ipcMain` listener and handler — including ones registered later
 * by other modules (electron/media.ts) — ignore messages from frames that
 * aren't the app's own pages. One choke point instead of a check in every
 * handler, so a new handler can't forget it.
 *
 * Untrusted `send`s are dropped; untrusted `invoke`s reject.
 */
export function installIpcSenderCheck(
  ipc: IpcSurface,
  origins: AppOrigins,
  onReject: (channel: string, url: string | undefined) => void = () => {}
): void {
  const wrapped = new WeakMap<Listener, Listener>();
  const describe = (event: SenderEvent) => {
    try {
      return event.senderFrame?.url;
    } catch {
      return undefined;
    }
  };

  const guardListener = (channel: string, listener: Listener): Listener => {
    const existing = wrapped.get(listener);
    if (existing) return existing;
    const guarded: Listener = (event, ...args) => {
      if (!isTrustedSender(event, origins)) {
        onReject(channel, describe(event));
        return;
      }
      listener(event, ...args);
    };
    wrapped.set(listener, guarded);
    return guarded;
  };
  const guardHandler =
    (channel: string, handler: Handler): Handler =>
    (event, ...args) => {
      if (!isTrustedSender(event, origins)) {
        onReject(channel, describe(event));
        throw new Error(`Rejected IPC "${channel}" from an untrusted frame`);
      }
      return handler(event, ...args);
    };

  const on = ipc.on.bind(ipc);
  const once = ipc.once.bind(ipc);
  const addListener = ipc.addListener.bind(ipc);
  const removeListener = ipc.removeListener.bind(ipc);
  const off = ipc.off.bind(ipc);
  const handle = ipc.handle.bind(ipc);
  const handleOnce = ipc.handleOnce.bind(ipc);

  // The casts restate IpcMain's own signatures; `this` is returned for chaining.
  ipc.on = ((channel: string, listener: Listener) =>
    on(channel, guardListener(channel, listener))) as IpcMain["on"];
  ipc.addListener = ((channel: string, listener: Listener) =>
    addListener(channel, guardListener(channel, listener))) as IpcMain["addListener"];
  ipc.once = ((channel: string, listener: Listener) =>
    once(channel, guardListener(channel, listener))) as IpcMain["once"];
  ipc.removeListener = ((channel: string, listener: Listener) =>
    removeListener(channel, wrapped.get(listener) ?? listener)) as IpcMain["removeListener"];
  ipc.off = ((channel: string, listener: Listener) =>
    off(channel, wrapped.get(listener) ?? listener)) as IpcMain["off"];
  ipc.handle = ((channel: string, handler: Handler) =>
    handle(channel, guardHandler(channel, handler))) as IpcMain["handle"];
  ipc.handleOnce = ((channel: string, handler: Handler) =>
    handleOnce(channel, guardHandler(channel, handler))) as IpcMain["handleOnce"];
}
