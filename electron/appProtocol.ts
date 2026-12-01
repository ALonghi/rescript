/**
 * Serving the Next static export over the custom app:// scheme in packaged
 * builds, and dropping Chromium's caches when the app version changes so an
 * update never serves last version's assets. The scheme itself is registered
 * as privileged in main.ts, which has to order that against Sentry's init.
 */
import { app, net, protocol, session } from "electron";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";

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

export function registerAppProtocol(): void {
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
export async function clearCachesIfUpdated(): Promise<void> {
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
