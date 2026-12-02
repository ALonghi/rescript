#!/usr/bin/env bun
/**
 * Fail fast unless this Bun has the built-in type checker (`bun check`, Bun
 * 1.4+). Older Bun reads `bun check` as `bun run check`, the package.json
 * script that runs typecheck, which runs `bun check` again: an endless loop in
 * the pre-commit hook instead of an error. Bun doesn't enforce the
 * `packageManager` pin, so a contributor's Bun can be older than it.
 */
const MIN = "1.4.0";

if (!Bun.semver.satisfies(Bun.version, `>=${MIN}`)) {
  console.error(
    `Bun ${Bun.version} has no built-in type checker: \`bun check\` needs Bun ${MIN} or later ` +
      `(package.json "packageManager" has the version this repo uses). Run \`bun upgrade\`.`
  );
  process.exit(1);
}
