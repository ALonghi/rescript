/**
 * Points git at the versioned hooks in .githooks/ (lint, typecheck and tests
 * on commit; builds on push). Runs on `bun install` (postinstall). A no-op
 * outside a git checkout, e.g. when installing from a tarball.
 */
import { execFileSync } from "node:child_process";

try {
  execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
  execFileSync("git", ["config", "core.hooksPath", ".githooks"]);
} catch {
  // Not a git checkout, or git isn't installed: nothing to hook into.
}
