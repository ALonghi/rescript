/**
 * Crash-report scrubbing shared by the renderer (lib/sentry.ts) and the
 * Electron main process (electron/sentry.ts). No imports, so both bundles
 * compile it unchanged.
 */

type Scrub = (input: string) => string;

/**
 * Absolute paths leak the OS account name. Keep the directory shape and
 * replace only the account segment: knowing a failure happened under Movies
 * vs Downloads is useful, knowing *whose* isn't. Matches inside `file://` URLs
 * too, including Windows ones (`file:///C:/Users/<name>/…`).
 */
const USER_DIR_RE = /((?:\/Users|\/home|[A-Za-z]:\\Users)[/\\])[^/\\\s'"]+/g;

export function scrubUserDirs(input: string): string {
  return input.replace(USER_DIR_RE, "$1<user>");
}

/**
 * Scrubber for the main process: `home` (the OS home directory) is replaced
 * outright, and any other user-rooted path loses its account segment. Home is
 * matched as written and in the forms a `file://` URL carries it (forward
 * slashes, percent-encoded), so a Windows profile outside `C:\\Users`
 * (`file:///D:/Profiles/<name>/…`) doesn't slip past the user-dir pattern.
 */
export function pathScrubber(home: string): Scrub {
  const slashed = home.replace(/\\/g, "/");
  const forms = [...new Set([home, slashed, encodeURI(slashed)])].filter(Boolean);
  return (input) =>
    scrubUserDirs(forms.reduce((text, form) => text.split(form).join("<home>"), input));
}

/** Recursively scrub the string leaves of a breadcrumb/event payload. */
export function scrubDeep(value: unknown, scrub: Scrub, depth = 0): unknown {
  if (depth > 4) return value;
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, scrub, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        scrubDeep(v, scrub, depth + 1),
      ])
    );
  }
  return value;
}

/**
 * Scrub a breadcrumb's message and its `data`, in place. `data` is where the
 * SDKs put request URLs (fetch, XHR, Electron's `electron.net`, which records
 * the `file://` reads of the `app://` handler under the install path) and
 * console arguments.
 */
export function scrubBreadcrumb<
  B extends { message?: string; data?: Record<string, unknown> },
>(breadcrumb: B, scrub: Scrub): B {
  if (breadcrumb.message) breadcrumb.message = scrub(breadcrumb.message);
  if (breadcrumb.data) {
    breadcrumb.data = scrubDeep(breadcrumb.data, scrub) as Record<string, unknown>;
  }
  return breadcrumb;
}
