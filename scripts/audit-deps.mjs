#!/usr/bin/env bun
/**
 * Dependency vulnerability audit: `bun audit` against the npm advisory
 * database, failing on high or critical advisories.
 *
 * Every installed package counts, devDependencies included: electron,
 * electron-updater and electron-log are devDependencies here but are bundled
 * into the shipped app, and the rest run on the machines that build it.
 *
 * An advisory that can't be fixed yet (a dependency pins the vulnerable
 * version) and doesn't apply to how we use the package goes in
 * scripts/audit-allowlist.json, with the reason.
 *
 * Needs the network: it sends the registry the installed package names and
 * versions (what `bun install` already fetches), nothing from the repo itself.
 * Offline, it warns and passes so a push from a train doesn't fail at random;
 * `--require-network` (used by `make ci`) makes that a failure instead.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FAIL_AT = ["high", "critical"];
const ALLOWLIST_PATH = "scripts/audit-allowlist.json";
// A healthy audit takes well under a second; on a network that drops packets
// instead of refusing, this is how long a push waits before giving up.
const TIMEOUT_MS = 15_000;
const requireNetwork = process.argv.includes("--require-network");

const NETWORK_ERROR =
  /ConnectionRefused|ConnectionClosed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|Timeout|timed out|Unable to connect|DNS|NetworkUnreachable|HostUnreachable|getaddrinfo|\b5\d\d\b/i;

function runAudit() {
  const res = spawnSync("bun", ["audit", "--json"], {
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = res.stdout?.trim() ?? "";
  const stderr = `${res.stderr ?? ""}${res.error ? ` ${res.error.message}` : ""}`.trim();
  if (stdout.startsWith("{")) {
    try {
      return { report: JSON.parse(stdout) };
    } catch {
      // fall through: truncated output
    }
  }
  const timedOut = res.error?.code === "ETIMEDOUT" || res.signal === "SIGTERM";
  return {
    error: timedOut ? `no answer within ${TIMEOUT_MS / 1000}s` : stderr || "no output",
    network: timedOut || NETWORK_ERROR.test(stderr),
    timedOut,
  };
}

let result = runAudit();
// One retry for a dropped connection, but not after a timeout: that would
// double the wait on a network that isn't there.
if (result.error && result.network && !result.timedOut) result = runAudit();

if (result.error) {
  const reason = result.error.split("\n").slice(-3).join(" ").slice(0, 300);
  if (result.network && !requireNetwork) {
    console.warn(
      `[audit] ⚠ Skipped: couldn't reach the npm advisory database (${reason}).\n` +
        "[audit]   Run `bun run check:audit` once you're back online."
    );
    process.exit(0);
  }
  console.error(
    `[audit] ✖ \`bun audit\` failed${result.network ? " (no network)" : ""}: ${reason}`
  );
  process.exit(1);
}

/** @type {{ id: string, package: string, reason: string }[]} */
const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8")).advisories;
const ghsa = (url) => /GHSA-[\w-]+/.exec(url ?? "")?.[0] ?? String(url);
const allowed = (pkg, id) => allowlist.some((entry) => entry.package === pkg && entry.id === id);

const blocking = [];
const seen = new Set();
let lower = 0;
for (const [pkg, advisories] of Object.entries(result.report)) {
  for (const advisory of advisories) {
    const id = ghsa(advisory.url);
    seen.add(`${pkg} ${id}`);
    if (!FAIL_AT.includes(advisory.severity)) {
      lower++;
      continue;
    }
    if (allowed(pkg, id)) continue;
    blocking.push({ ...advisory, pkg, id });
  }
}

const stale = allowlist.filter((entry) => !seen.has(`${entry.package} ${entry.id}`));
for (const entry of stale) {
  console.warn(
    `[audit] Note: ${entry.package} ${entry.id} is allowlisted but no longer reported; ` +
      `remove it from ${ALLOWLIST_PATH}.`
  );
}

if (blocking.length > 0) {
  console.error(`\n[audit] ✖ ${blocking.length} high/critical advisories:\n`);
  for (const { pkg, id, severity, title, vulnerable_versions: range } of blocking) {
    console.error(`  ${severity.padEnd(8)} ${pkg} ${range}  ${title}\n           https://github.com/advisories/${id}`);
  }
  console.error(
    [
      "",
      "Fix: `bun audit fix` (within your ranges), or bump the parent dependency.",
      "`bun why <package>` shows what pulls a package in. If it can't be fixed yet and",
      `doesn't apply to us, allowlist it in ${ALLOWLIST_PATH} with the reason.`,
      "Skip the hook once with `git push --no-verify`.",
      "",
    ].join("\n")
  );
  process.exit(1);
}

const allowedCount = allowlist.length - stale.length;
console.log(
  `[audit] No unaddressed high/critical advisories` +
    ` (${allowedCount} allowlisted, ${lower} low/moderate not blocking).`
);
