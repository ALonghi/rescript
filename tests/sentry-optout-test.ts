/**
 * The renderer's crash-report opt-out (lib/sentry.ts) applies mid-session:
 * once "Help improve the app" is off, nothing reaches Sentry, the SDK's own
 * captures (uncaught errors, unhandled rejections) included, and turning it
 * back on resumes reporting. Drives the real SDK with fetch stubbed out.
 * Run: bun tests/sentry-optout-test.ts
 */
// The SDK and lib/sentry load after the browser globals below are stubbed.
export {};

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const store = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.window = globalThis;
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
const sent: string[] = [];
g.fetch = async (_url: string, init: { body: string }) => {
  sent.push(String(init.body));
  return new Response("{}", { status: 200 });
};
// Nothing listens there: fetch is stubbed above.
const fakeDsn = "http://0123456789abcdef0123456789abcdef@127.0.0.1:9/1";
process.env.NEXT_PUBLIC_SENTRY_DSN = fakeDsn;

const Sentry = await import("@sentry/react");
const { initSentry, reportError } = await import("../lib/sentry");
const { setTelemetryEnabled } = await import("../lib/telemetry");

type ErrorHandler = (msg: string, url: string, line: number, col: number, err: Error) => void;
type RejectionHandler = (event: { reason: unknown }) => void;

/** What the browser does with an uncaught error and an unhandled rejection. */
function crash(label: string) {
  Sentry.addBreadcrumb({ message: `${label} breadcrumb` });
  (g.onerror as ErrorHandler)(label, "app://x.js", 1, 1, new Error(`${label} uncaught`));
  (g.onunhandledrejection as RejectionHandler)({ reason: new Error(`${label} rejection`) });
  reportError(new Error(`${label} reported`), "test");
}

async function sentSince(from: number): Promise<string> {
  await Sentry.flush(2000);
  return sent.slice(from).join("\n");
}

initSentry();
assert(typeof g.onerror === "function", "the SDK hooks window.onerror");
assert(typeof g.onunhandledrejection === "function", "the SDK hooks unhandled rejections");

{
  const from = sent.length;
  crash("on");
  const body = await sentSince(from);
  for (const what of ["uncaught", "rejection", "reported"]) {
    assert(body.includes(`on ${what}`), `enabled: ${what} is reported`);
  }
}

{
  setTelemetryEnabled(false);
  const from = sent.length;
  crash("off");
  const body = await sentSince(from);
  assert(body === "", `opted out: nothing is sent, got ${body.slice(0, 300)}`);
}

{
  setTelemetryEnabled(true);
  const from = sent.length;
  crash("again");
  const body = await sentSince(from);
  assert(body.includes("again uncaught"), "opting back in resumes reporting");
  assert(!body.includes("off breadcrumb"), "breadcrumbs from the opted-out stretch are not kept");
}

console.log("ALL SENTRY OPT-OUT TESTS PASSED");
