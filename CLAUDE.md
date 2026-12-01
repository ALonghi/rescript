# Rescript: notes for contributors and AI agents

Rescript is a fully offline, transcript-based video and audio editor: Next.js
16 (App Router, client-only editor), React 19, TypeScript, Tailwind, a zustand
store, transcription in a Web Worker, and an optional Electron shell. Bun
installs dependencies and runs scripts and tests.

This file is the source of truth for project rules. `AGENTS.md` points here.

## Commands

```bash
make setup                 # bun install (also installs the git hooks)
bun run check              # file length, lint, typecheck, tests (pre-commit hook)
bun run check:build        # web and Electron builds (pre-push hook)
bun run check:file-length  # just the file length rule
```

There is no CI. The hooks in `.githooks/` are the only gate, so don't skip
them with `--no-verify` to land a change that fails them.

## File length: no source file over 750 lines

**Rule:** no source file (`.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.css` and
friends, anywhere in the repo, including `electron/`, `scripts/`, `workers/`
and `tests/`) may be longer than **750 lines**.
`scripts/check-file-length.mjs` enforces it as the first step of
`bun run check`, so it runs on every commit. Fixtures, vendored and generated
output (`tests/fixtures/`, `public/vendor/`, `out/`, `electron-dist/`, …),
lockfiles and binaries are exempt.

### Why

A file that grows past 750 lines is almost always doing more than one job: a
component that also owns data fetching, keyboard handling and five
subcomponents; a store that mixes media loading, edit history and playback; a
worker that is model registry, pipeline and message router at once. That makes
it hard to read, hard to test in isolation, a merge-conflict magnet when
several branches touch it, and expensive for an agent to load into context.
The line count is the cheap, objective signal. The point is the organization
behind it.

So **fix the organization, not the number.** Don't squeeze a file under the
limit by joining lines, deleting useful comments or moving code into a
grab-bag `utils.ts`. Split along responsibilities so each new module has a
name that says what it does.

### Grandfathered files (the ratchet)

Six files were already over the limit when the rule landed:
`workers/transcription.worker.ts`, `lib/store.ts`,
`components/ProjectLibrary.tsx`, `components/Timeline.tsx`,
`components/ExportDialog.tsx` and `lib/align.ts`.
`scripts/file-length-baseline.json` lists them with the most lines each one
may have. That file is the source of truth, not this list.

- They may **shrink but never grow.** Adding a feature to one of them means
  extracting at least as many lines as you add. Usually that means putting the
  new code in its own module and wiring it in with a few lines.
- After shrinking one, run `bun scripts/check-file-length.mjs --tighten` to
  lower its baseline so the space you freed can't be refilled.
- Once a file is at 750 lines or fewer it **must** come off the list
  (`--tighten` does that). The check fails on a stale entry.
- **Never add a file to the baseline** or raise a count. A new file over the
  limit has to be split.

`docs/file-length-split-plan.md` proposes how to break up each of the six. Do
those splits as dedicated refactors, not inside a feature branch.

### How to split, in this codebase

Ask "what are the separate jobs in here?" and give each one a module. Typical
seams:

**Components** (`components/`)
- **Subcomponents.** A component file should hold one main component, plus
  only small private helpers. Move list items, toolbars, menus, tabs and
  dialogs' panes into their own files. When a component grows a family, give
  it a folder: `components/timeline/TimelineTransport.tsx`,
  `components/timeline/TimelineOverlays.tsx`, with the entry component still
  at `components/Timeline.tsx` (or `components/timeline/index.tsx`).
- **Hooks.** Stateful behavior that isn't rendering (fetch-and-refresh,
  pointer drag state machines, keyboard navigation, resize/zoom/scroll
  bookkeeping, an export job's progress and errors) belongs in a `useXxx`
  hook. Shared hooks go in `hooks/`; hooks used by one component family can
  live next to it (`components/timeline/useTimelineDrag.ts`).
- **Pure helpers.** Canvas painting, geometry, formatting and option tables
  are plain functions and constants. Put them in a `.ts` file (in `lib/`, or
  next to the component) where tests can import them without React.

**The zustand store** (`lib/store.ts`)

Split the store into **slices**, one per area of state, combined into the one
`useEditorStore` so components and selectors don't change:

```ts
// lib/store/playbackSlice.ts
import type { StateCreator } from "zustand";
import type { EditorState } from "./types";

export type PlaybackSlice = Pick<
  EditorState,
  "currentTime" | "playing" | "videoEl" | "playbackRate" | "seekTo" | "togglePlayback"
>;

export const createPlaybackSlice: StateCreator<EditorState, [], [], PlaybackSlice> = (
  set,
  get
) => ({
  currentTime: 0,
  playing: false,
  videoEl: null,
  playbackRate: DEFAULT_PLAYBACK_RATE,
  seekTo: (t) => { /* … */ },
  togglePlayback: () => { /* … */ },
});

// lib/store/index.ts
export const useEditorStore = create<EditorState>()((...a) => ({
  ...createMediaSlice(...a),
  ...createTranscriptSlice(...a),
  ...createEditsSlice(...a),
  ...createPlaybackSlice(...a),
  ...createExportSlice(...a),
}));
```

- `EditorState` is the intersection of the slice types and lives in
  `lib/store/types.ts`, so slices can read each other through `get()` without
  import cycles.
- Logic that doesn't need `set`/`get` (snapshot diffing, id allocation,
  resource cleanup) goes in plain modules. `lib/edits.ts` and
  `lib/speakers.ts` already work this way: the store calls pure functions and
  stores the result.
- Cross-slice actions such as `reset` or `loadVideo` live in the slice that
  owns the main state they touch and call the other slices' actions through
  `get()`. They don't reach into other slices' fields.

**Workers and `lib/` pipelines.** Keep the worker entry file to message
routing and wire each stage (model loading, VAD, ASR, alignment,
diarization) in its own module. A large algorithm module splits by stage, with
a small index that composes the stages and keeps the public import path.

### Other files to keep an eye on

`electron/main.ts` (743) and `lib/serializeTranscript.ts` (743) sit just
under the limit. The next feature that touches them should extract something
first (e.g. IPC handlers out of `electron/main.ts`) instead of nudging them over.
