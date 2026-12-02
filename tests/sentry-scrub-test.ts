/**
 * Crash-report scrubbing (lib/sentry.ts, lib/sentryScrub.ts): user paths and
 * media filenames are redacted, in breadcrumb data too, and scrubbing stays
 * linear — it runs on every breadcrumb string.
 * Run: bun tests/sentry-scrub-test.ts
 */
import { scrubText } from "../lib/sentry";
import { pathScrubber, scrubBreadcrumb } from "../lib/sentryScrub";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

{
  const cases: [string, string][] = [
    ["Could not parse interview.srt", "Could not parse <filename>"],
    ["open /Users/alice/Movies/a.mp4 failed", "open /Users/<user>/Movies/<filename> failed"],
    ["C:\\Users\\bob\\x", "C:\\Users\\<user>\\x"],
    ["read 'my talk.mov'", "read '<filename>'"],
    ["blob:app://localhost/1234 gone", "<url> gone"],
    ["no media here.ts", "no media here.ts"],
  ];
  for (const [input, expected] of cases) {
    const actual = scrubText(input);
    assert(actual === expected, `scrub ${JSON.stringify(input)} -> ${JSON.stringify(actual)}`);
  }
  console.log("scrub: ok");
}

{
  // Main process (electron/sentry.ts): Electron's net breadcrumbs record the
  // URL of every request, the app:// handler's file:// reads of the install
  // path included. The account name must not survive, on any OS.
  const linux = pathScrubber("/home/alice");
  const net = scrubBreadcrumb(
    {
      category: "electron.net",
      type: "http",
      data: {
        url: "file:///home/alice/Apps/rescript/resources/app.asar/out/index.html",
        method: "GET",
        status_code: 200,
        nested: { urls: ["file:///home/alice/x.js", "file:///home/bob/y.js"] },
      },
    },
    linux
  );
  const expected = {
    category: "electron.net",
    type: "http",
    data: {
      url: "file://<home>/Apps/rescript/resources/app.asar/out/index.html",
      method: "GET",
      status_code: 200,
      nested: { urls: ["file://<home>/x.js", "file:///home/<user>/y.js"] },
    },
  };
  assert(JSON.stringify(net) === JSON.stringify(expected), `net breadcrumb: ${JSON.stringify(net)}`);

  const windows = pathScrubber("C:\\Users\\Alice");
  const cases: [string, string][] = [
    ["file:///C:/Users/Alice/AppData/Local/Programs/rescript/index.html", "file:///<home>/AppData/Local/Programs/rescript/index.html"],
    ["file:///C:/Users/Bob/AppData/x", "file:///C:/Users/<user>/AppData/x"],
    ["C:\\Users\\Alice\\AppData\\Local\\x", "<home>\\AppData\\Local\\x"],
    ["file:///Users/alice/Applications/Rescript.app/x", "file:///Users/<user>/Applications/Rescript.app/x"],
  ];
  for (const [input, want] of cases) {
    const got = scrubBreadcrumb({ data: { url: input } }, windows).data.url;
    assert(got === want, `main scrub ${JSON.stringify(input)} -> ${JSON.stringify(got)}`);
  }
  // A profile outside \\Users, or a name a file:// URL percent-encodes: only
  // the home directory itself identifies the account there.
  const profiles: [string, string, string][] = [
    ["D:\\Profiles\\alice", "file:///D:/Profiles/alice/AppData/Local/Programs/rescript/index.html", "file:///<home>/AppData/Local/Programs/rescript/index.html"],
    ["/srv/josé", "file:///srv/jos%C3%A9/rescript/index.html", "file://<home>/rescript/index.html"],
  ];
  for (const [home, input, want] of profiles) {
    const got = scrubBreadcrumb({ data: { url: input } }, pathScrubber(home)).data.url;
    assert(got === want, `home ${home}: ${JSON.stringify(input)} -> ${JSON.stringify(got)}`);
  }
  const message = scrubBreadcrumb({ message: "loaded /home/alice/a" }, linux).message;
  assert(message === "loaded <home>/a", `breadcrumb message: ${message}`);

  // Renderer: the same walk with the renderer's scrubber.
  const fetchCrumb = scrubBreadcrumb({ data: { url: "file:///Users/carol/Movies/talk.mov" } }, scrubText);
  assert(fetchCrumb.data.url === "<url>", `renderer breadcrumb data: ${fetchCrumb.data.url}`);
  console.log("breadcrumb data: ok");
}

{
  // A long token with no extension used to take ~1s per 20k chars (quadratic).
  const long = "a.".repeat(100_000);
  const started = performance.now();
  scrubText(long);
  const elapsed = performance.now() - started;
  assert(elapsed < 1_000, `scrubbing 200k chars took ${elapsed.toFixed(0)}ms (ReDoS?)`);
  console.log("scrub redos: ok");
}

console.log("ALL SENTRY SCRUB TESTS PASSED");
