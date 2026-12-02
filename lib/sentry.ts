import * as Sentry from "@sentry/react";
import { isElectron } from "./platform";
import { NO_PERSONAL_DATA } from "./sentryDataCollection";
import { scrubBreadcrumb, scrubDeep, scrubUserDirs } from "./sentryScrub";
import { isTelemetryEnabled } from "./telemetry";

/**
 * Crash reporting for the renderer (web app and Electron alike).
 *
 * Governed by the same opt-out as usage telemetry: if "Help improve the app" is
 * off at launch, the SDK is never initialised, so nothing is captured and
 * nothing is sent. Turning it off mid-session stops reporting at once, the
 * SDK's own captures (uncaught errors, unhandled rejections) included, and
 * turning it back on resumes it; an SDK that was never started waits for the
 * next launch.
 */

const MEDIA_EXT =
  "mp4|mov|m4v|webm|mkv|avi|mp3|wav|m4a|aac|flac|ogg|opus|srt|vtt|json|txt|md";

/**
 * Filenames containing spaces realistically show up quoted. Path separators are
 * excluded from the inner class so a quoted *path* falls through to
 * scrubUserDirs and FILENAME_RE instead of being swallowed whole.
 */
// eslint-disable-next-line security/detect-non-literal-regexp -- built from the MEDIA_EXT constant
const QUOTED_FILE_RE = new RegExp(
  String.raw`(['"])([^'"\/\\]*\.(?:${MEDIA_EXT}))\1`,
  "gi"
);

/**
 * Bare filename token, bounded by whitespace, quotes, or separators. Bounding
 * matters: an earlier version allowed spaces in the stem and greedily ate the
 * words before the name, turning "Could not parse interview.srt" into just
 * "<filename>" — which would collapse every import failure into one
 * indistinguishable Sentry group.
 */
// The lookbehind pins each match to the start of a token. Without it, a long
// token with no media extension was rescanned from every position inside it:
// quadratic, ~1s per 20k chars, on every breadcrumb string.
// eslint-disable-next-line security/detect-non-literal-regexp -- built from the MEDIA_EXT constant
const FILENAME_RE = new RegExp(
  String.raw`(?<![^\s\/\\'"<>|])[^\s\/\\'"<>|]*\.(?:${MEDIA_EXT})\b`,
  "gi"
);

/** `blob:` and `file:` URLs can both identify the user's media. */
const URL_RE = /\b(?:blob|file):[^\s"')]+/gi;

/**
 * Redact user-identifying substrings from any free-text field we send, while
 * leaving enough of the message to group and act on. Idempotent.
 */
export function scrubText(input: string): string {
  return scrubUserDirs(input.replace(URL_RE, "<url>"))
    .replace(QUOTED_FILE_RE, (_match, quote: string) => `${quote}<filename>${quote}`)
    .replace(FILENAME_RE, "<filename>");
}

/** Noise we can never act on, so it only costs quota and attention. */
const IGNORE_ERRORS = [
  // Benign layout-loop warning browsers surface as an error event.
  "ResizeObserver loop completed with undelivered notifications",
  "ResizeObserver loop limit exceeded",
  // Extensions and injected scripts, not our code.
  /^Non-Error promise rejection captured/,
  /chrome-extension:\/\//,
  /moz-extension:\/\//,
];

export function initSentry() {
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
  // No DSN in local dev or a fork's build — stay entirely inert rather than
  // warn, so contributors don't need Sentry credentials to run the app.
  if (!dsn) return;
  if (!isTelemetryEnabled()) return;

  Sentry.init({
    dsn,
    release: process.env.NEXT_PUBLIC_APP_VERSION,
    environment: process.env.NODE_ENV,
    // Never attach IP address, cookies, headers or anything else personal.
    dataCollection: NO_PERSONAL_DATA,
    tracesSampleRate: 0,
    // Client reports count the events beforeSend dropped, so an opted-out
    // session would still talk to Sentry. They're quota bookkeeping we never use.
    sendClientReports: false,
    ignoreErrors: IGNORE_ERRORS,
    initialScope: {
      tags: { surface: isElectron ? "desktop" : "web" },
    },

    // Checked on every event rather than by tearing the client down, so the
    // Settings toggle takes effect immediately in both directions.
    beforeBreadcrumb(breadcrumb) {
      if (!isTelemetryEnabled()) return null;
      // Console breadcrumbs forward whatever was passed to console.error, which
      // in this codebase is often a raw error from ffmpeg or IndexedDB. Keep the
      // fact that it happened; scrub the payload.
      return scrubBreadcrumb(breadcrumb, scrubText);
    },

    beforeSend(event) {
      if (!isTelemetryEnabled()) return null;
      for (const value of event.exception?.values ?? []) {
        if (value.value) value.value = scrubText(value.value);
      }
      if (event.message) event.message = scrubText(event.message);
      // Blob URLs of the loaded media end up here on the web build.
      if (event.request?.url) event.request.url = scrubText(event.request.url);
      if (event.extra) {
        event.extra = scrubDeep(event.extra, scrubText) as Record<string, unknown>;
      }
      return event;
    },
  });
}

/**
 * Report a handled failure that the UI already surfaced to the user. The message
 * shown to them is deliberately friendly and lossy, so send the underlying error
 * with a tag describing where the pipeline gave up.
 */
export function reportError(error: unknown, stage: string) {
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return;
  if (!isTelemetryEnabled()) return;
  // Native media errors carry ffmpeg's stderr tail — the only record of what
  // actually went wrong. Scrubbed of paths by beforeSend like any other extra.
  const detail =
    error && typeof error === "object" && "detail" in error
      ? (error as { detail?: unknown }).detail
      : undefined;
  Sentry.captureException(error, {
    tags: { stage },
    ...(typeof detail === "string" ? { extra: { detail } } : {}),
  });
}
