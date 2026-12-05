/**
 * Every `tests/*-test.ts` runs in `bun run check`: each is named in one of
 * package.json's test scripts. A test file nothing runs passes forever.
 * Run: bun tests/test-registry-test.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const scripts: Record<string, string> = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
const run = Object.entries(scripts)
  .filter(([name]) => name === "test" || name.startsWith("test:"))
  .map(([, command]) => command)
  .join(" ");
const named = new Set([...run.matchAll(/bun (tests\/[\w.-]+-test\.ts)/g)].map((m) => m[1]));
const files = readdirSync(join(root, "tests"))
  .filter((f) => f.endsWith("-test.ts"))
  .map((f) => `tests/${f}`);
const missing = files.filter((f) => !named.has(f));
if (missing.length > 0) throw new Error(`not run by bun run check (add to a test:* script in package.json):\n  ${missing.join("\n  ")}`);
const gone = [...named].filter((f) => !files.includes(f));
if (gone.length > 0) throw new Error(`package.json runs test files that don't exist:\n  ${gone.join("\n  ")}`);
console.log(`test registry: all ${files.length} test files run by bun run check`);
