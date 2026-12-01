# AGENTS.md

Project rules and conventions for AI coding agents live in
[CLAUDE.md](./CLAUDE.md). Read it before changing code: it applies to every
agent and every human contributor, not just Claude.

The rule you're most likely to hit: **no source file may be longer than 750
lines.** `bun run check` (the pre-commit hook) enforces it. A few older
files are grandfathered in `scripts/file-length-baseline.json` and may only shrink.
Split by responsibility rather than squeezing lines; CLAUDE.md explains how.
