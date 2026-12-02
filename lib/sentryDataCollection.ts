/**
 * What the Sentry SDKs may collect on their own, shared by the renderer
 * (lib/sentry.ts) and the Electron main process (electron/sentry.ts) so the
 * two can't drift apart.
 *
 * Since v11 (@sentry/react 11, @sentry/electron 8) an unset `dataCollection`
 * means *collect everything*: user info and the IP address, cookies, headers,
 * request and response bodies, query strings, and local variables in stack
 * frames. That replaced `sendDefaultPii: false`, which used to keep all of it
 * off. Every category is switched off here explicitly, so a field the SDK adds
 * later is the only thing that could default on.
 *
 * Crash reports keep what they're for: the error, its stack trace and the
 * scrubbed breadcrumbs (see `scrubText` / `scrubPaths` and lib/sentryScrub.ts).
 */
import type { BrowserOptions } from "@sentry/react";

export const NO_PERSONAL_DATA = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
} satisfies Required<Omit<NonNullable<BrowserOptions["dataCollection"]>, "frameContextLines">>;
