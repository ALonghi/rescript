/**
 * Every `tests/*-test.ts` runs in `bun run check`: each is named in one of
 * package.json's `test:*` scripts, which scripts/check.mjs reads to find the
 * tests it runs. A test file nothing runs passes forever.
 * Run: bun tests/test-registry-test.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSteps, STEP_COSTS, TEST_COMMAND, testFiles } from "../scripts/check/plan.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const scripts: Record<string, string> = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
const files = readdirSync(join(root, "tests"))
  .filter((f) => f.endsWith("-test.ts"))
  .map((f) => `tests/${f}`);

// What the runner runs, straight from the function it builds its steps with.
const run = new Set(checkSteps(scripts).map((s) => s.name));

const missing = files.filter((f) => !run.has(f));
if (missing.length > 0) {
  throw new Error(`not run by bun run check (add to a test:* script in package.json):\n  ${missing.join("\n  ")}`);
}
const listed = testFiles(scripts).map((t) => t.file);
const gone = [...new Set(listed)].filter((f) => !files.includes(f));
if (gone.length > 0) throw new Error(`package.json runs test files that don't exist:\n  ${gone.join("\n  ")}`);
const twice = listed.filter((f, i) => listed.indexOf(f) !== i);
if (twice.length > 0) throw new Error(`listed in more than one test:* script:\n  ${twice.join("\n  ")}`);

// Anything that says "bun tests/…" in a test:* script but isn't a *-test.ts
// file the runner picks up would be dropped silently.
for (const [name, command] of Object.entries(scripts)) {
  if (!name.startsWith("test:")) continue;
  for (const part of command.split("&&").map((p) => p.trim())) {
    if (!TEST_COMMAND.test(part)) {
      throw new Error(`${name}: "${part}" isn't "bun tests/<name>-test.ts", so bun run check wouldn't run it`);
    }
  }
}

// A cost for a test that no longer exists is stale.
const staleCosts = Object.keys(STEP_COSTS).filter((k) => k.startsWith("tests/") && !files.includes(k));
if (staleCosts.length > 0) throw new Error(`STEP_COSTS in scripts/check/plan.mjs lists missing tests:\n  ${staleCosts.join("\n  ")}`);

console.log(`test registry: all ${files.length} test files run by bun run check`);
