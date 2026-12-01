/**
 * The desktop shell's trust boundary (electron/security.ts): which links may
 * leave the app, which pages count as the app, and that IPC from any other
 * frame never reaches a handler.
 * Run: bun tests/electron-security-test.ts
 */
import { EventEmitter } from "node:events";
import {
  confineToApp,
  installIpcSenderCheck,
  isAppUrl,
  isSafeExternalUrl,
  isTrustedSender,
} from "../electron/security";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const packaged = { devServerUrl: null };
const dev = { devServerUrl: "http://localhost:3000" };

{
  for (const url of ["https://github.com/ALonghi/rescript", "http://example.com/x"]) {
    assert(isSafeExternalUrl(url), `external ok: ${url}`);
  }
  for (const url of [
    "file:///etc/passwd",
    "smb://host/share",
    // eslint-disable-next-line no-script-url -- the URL being rejected
    "javascript:alert(1)",
    "ms-msdt:/id",
    "app://localhost/",
    "not a url",
  ]) {
    assert(!isSafeExternalUrl(url), `external blocked: ${url}`);
  }
  console.log("external urls: ok");
}

{
  assert(isAppUrl("app://localhost/", packaged), "app root");
  assert(isAppUrl("app://localhost/editor/index.html?project=1", packaged), "app page");
  assert(!isAppUrl("app://evil/", packaged), "other app host");
  assert(!isAppUrl("http://localhost:3000/", packaged), "dev server when packaged");
  assert(isAppUrl("http://localhost:3000/editor", dev), "dev server in dev");
  // The old prefix check (`url.startsWith(DEV_SERVER_URL)`) let these through.
  assert(!isAppUrl("http://localhost:3000.evil.com/", dev), "dev server prefix host");
  assert(!isAppUrl("http://localhost:30001/", dev), "dev server prefix port");
  assert(!isAppUrl("https://localhost:3000/", dev), "dev server other scheme");
  assert(!isAppUrl("file:///tmp/x.html", dev), "file url");
  console.log("app urls: ok");
}

const frame = (url: string) => ({ senderFrame: { url } }) as never;
{
  assert(isTrustedSender(frame("app://localhost/"), packaged), "trusted sender");
  assert(!isTrustedSender(frame("https://example.com/"), packaged), "foreign sender");
  assert(!isTrustedSender({ senderFrame: null } as never, packaged), "destroyed frame");
  const disposed = {
    get senderFrame(): never {
      throw new Error("Render frame was disposed");
    },
  };
  assert(!isTrustedSender(disposed as never, packaged), "disposed frame throws");
  console.log("senders: ok");
}

{
  // EventEmitter stands in for ipcMain's on/once/off; handle() is faked.
  const ipc = new EventEmitter() as EventEmitter & {
    handle: (channel: string, fn: (...a: unknown[]) => unknown) => void;
    handleOnce: (channel: string, fn: (...a: unknown[]) => unknown) => void;
    invoke: (channel: string, event: unknown) => unknown;
  };
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  ipc.handle = (channel, fn) => void handlers.set(channel, fn);
  ipc.handleOnce = ipc.handle;
  ipc.invoke = (channel, event) => handlers.get(channel)!(event);

  const rejected: string[] = [];
  installIpcSenderCheck(ipc as never, packaged, (channel) => rejected.push(channel));

  let calls = 0;
  const listener = () => void calls++;
  ipc.on("ping", listener);
  ipc.emit("ping", frame("app://localhost/"));
  ipc.emit("ping", frame("https://example.com/"));
  assert(calls === 1, `listener ran ${calls} times`);
  assert(rejected.join() === "ping", "rejection reported");

  ipc.off("ping", listener);
  ipc.emit("ping", frame("app://localhost/"));
  assert(calls === 1, "off() removes the guarded listener");

  ipc.handle("ask", () => "answer");
  assert(ipc.invoke("ask", frame("app://localhost/")) === "answer", "trusted invoke");
  let threw = false;
  try {
    ipc.invoke("ask", frame("file:///tmp/evil.html"));
  } catch {
    threw = true;
  }
  assert(threw, "untrusted invoke rejects");
  console.log("ipc guard: ok");
}

{
  // A stand-in WebContents recording what the shell hands the OS browser.
  let openHandler: (d: { url: string }) => { action: string } = () => ({ action: "?" });
  let navigate: (e: { preventDefault(): void }, url: string) => void = () => {};
  const contents = {
    setWindowOpenHandler: (h: typeof openHandler) => void (openHandler = h),
    on: (_event: string, l: typeof navigate) => void (navigate = l),
  };
  const opened: string[] = [];
  confineToApp(contents as never, packaged, (url) => opened.push(url));

  for (const url of ["app://localhost/x", "https://github.com/", "file:///etc/passwd"]) {
    assert(openHandler({ url }).action === "deny", `window.open denied: ${url}`);
  }
  const prevented = (url: string) => {
    let stopped = false;
    navigate({ preventDefault: () => void (stopped = true) }, url);
    return stopped;
  };
  assert(!prevented("app://localhost/editor"), "app navigation allowed");
  assert(prevented("https://example.com/"), "web navigation cancelled");
  assert(prevented("file:///tmp/x.html"), "file navigation cancelled");
  assert(
    opened.join() === "https://github.com/,https://example.com/",
    `only web links reach the browser: ${opened.join()}`
  );
  console.log("confine to app: ok");
}

console.log("ALL ELECTRON SECURITY TESTS PASSED");
