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
bun run check:build        # typecheck, web and Electron builds (pre-push hook)
bun run check audio lint   # only the steps whose name or test group matches
bun run check --list       # the steps, longest first, with their memory cost
bun run check:file-length  # just the file length rule
```

`scripts/check.mjs` runs both gates in parallel: one step per core, every
step to the end however many fail (only the web build waits for, and is
skipped after, a failed web typecheck), one summary line when all pass and
each failure's full output when one doesn't. A test file runs only if a `test:*`
script in package.json names it (`tests/test-registry-test.ts` fails
otherwise). Tests run concurrently, so a test writes only into its own
`mkdtemp` directory: no fixed temp paths, no writes into the repo. A test
that renders through ffmpeg or Blender gets its measured time and peak
memory in `STEP_COSTS` (`scripts/check/plan.mjs`); the summary names a step
that peaks over its cost.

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

Six files were over the limit when the rule landed. `lib/align.ts`,
`workers/transcription.worker.ts`, `components/Timeline.tsx` and
`components/ExportDialog.tsx` have since been split. Two remain:
`lib/store.ts` and `components/ProjectLibrary.tsx`.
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

`docs/file-length-split-plan.md` proposes how to break up each of them.
The full splits are dedicated refactors. A feature branch that needs room in
one of these files extracts just enough to stay within its count, in the shape
the plan proposes (e.g. new store state goes in as a slice), so it moves the
file toward the plan rather than away from it.

### How to split, in this codebase

Ask "what are the separate jobs in here?" and give each one a module. Then
check that each new module is worth having:

- **Deep, not shallow.** A good module hides a lot of behavior behind a
  small interface: everything a caller has to know, including invariants and
  error behavior. Use the deletion test. If deleting the new file would just
  put its lines back into the one caller, it's a pass-through: a hook that only
  forwards two callbacks, a one-setter slice, or a `utils.ts` / `parts.tsx`
  grab-bag. Merge it back, or find a seam with more behind it.
- **Pull decisions out as pure functions.** Tab fallbacks, hit-testing, undo
  bookkeeping and file naming are decisions. Put them in plain `.ts` modules
  and test them there, without React, zustand or ONNX. A module's interface
  is its test surface: if a test has to import internals, the module is the
  wrong shape.
- **Inject a dependency only where something varies.** A port with two real
  adapters is worth it (two ASR engines; real models vs fakes in tests). One
  adapter is just indirection.
- **Keep code that must agree in one place.** For example, the timeline
  painter and its pointer hit-testing should share one geometry module.

Typical seams:

**Components** (`components/`)
- **Subcomponents.** A component file should hold one main component, plus
  only small private helpers. Move list items, toolbars, menus, tabs and
  dialogs' panes into their own files. When a component grows a family, give
  it a folder: `components/timeline/TimelineTransport.tsx`,
  `components/timeline/TimelineOverlays.tsx`, with the entry component still
  at `components/Timeline.tsx` (or `components/timeline/index.tsx`).
- **Hooks.** Stateful behavior that isn't rendering (fetch-and-refresh,
  pointer handling, keyboard navigation, resize/zoom/scroll bookkeeping, an
  export job's progress and errors) belongs in a `useXxx` hook. Shared hooks
  go in `hooks/`; hooks used by one component family can live next to it
  (`components/timeline/useTimelinePointer.ts`). A hook earns its file by
  hiding effects, races and cleanup, not by wrapping one `useState`.
- **State stays with the piece that uses it.** A tab's or panel's settings
  live in that tab's component, not in the dialog that hosts it.
- **Pure modules.** Geometry, decision rules, formatting, drag state machines
  and option tables are plain functions and constants. Put them in a `.ts`
  file (in `lib/`, or next to the component) where tests can import them
  without React. Canvas painting goes in a plain function too, so its inputs
  are explicit data.

**The zustand store** (`lib/store.ts`)

Split the store into **slices**, one per area of state, combined into the one
`useEditorStore` so components and selectors don't change. Each slice module
exports its type, its initial values and a creator that takes its
dependencies as arguments:

```ts
// lib/store/captionsSlice.ts
import type { StateCreator } from "zustand";
import type { EditorState } from "./types"; // type-only: no runtime import cycle

export type CaptionsSlice = {
  captions: CaptionSettings;
  setCaptionsEnabled: (enabled: boolean) => void;
};

export const CAPTIONS_INITIAL = { captions: DEFAULT_CAPTION_SETTINGS };

export function createCaptionsSlice(
  onChange: () => void // autosave, passed in by the store
): StateCreator<EditorState, [], [], CaptionsSlice> {
  return (set, get) => ({
    ...CAPTIONS_INITIAL,
    setCaptionsEnabled: (enabled) => {
      if (get().captions.enabled === enabled) return;
      set((s) => ({ captions: { ...s.captions, enabled } }));
      onChange();
    },
  });
}

// lib/store/index.ts
export const useEditorStore = create<EditorState>()((set, get, api) => ({
  ...createProjectSlice(bumpAutosave)(set, get, api),
  ...createEditsSlice(bumpAutosave)(set, get, api),
  ...createCaptionsSlice(bumpAutosave)(set, get, api),
  // …
  reset: () => set({ ...PROJECT_INITIAL, ...EDITS_INITIAL, ...CAPTIONS_INITIAL /* … */ }),
}));
```

- `EditorState` is the intersection of the slice types. Slices read each other
  through `get()`. While `lib/store.ts` is still one file, add a slice with
  `interface EditorState extends CaptionsSlice {}` (declaration merging) next
  to its import, so that two branches adding slices don't edit the same line.
- `reset`, `loadVideo` and `openProject` spread each slice's `*_INITIAL`
  instead of listing fields, so a new field can't be forgotten in one of them.
- Logic that doesn't need `set`/`get` goes in pure modules that take state and
  return the update: undo history (`lib/store/history.ts`), and the existing
  `lib/edits.ts` and `lib/speakers.ts`. The slice action then stays a line or
  two: `set(undo(get())); onChange();`.
- Don't make a slice for a couple of setters; that's a pass-through. Small
  view flags can stay in the store's index.

**Workers and `lib/` pipelines.** Keep the worker entry file to message
routing and error mapping. The pipeline it runs is a module of its own, with
models, the ASR engine and progress reporting passed in, so tests can drive it
with fakes. A large algorithm module splits by stage, with an `index.ts` that
composes the stages and exports only the public interface.

### Other files to keep an eye on

These sit just under the limit. The next feature that touches one should
extract something first instead of nudging it over:

- `electron/main.ts` (631): `app://` static serving went to
  `electron/appProtocol.ts` and the application menu's window bookkeeping
  to `electron/appMenu.ts`. The remaining IPC handlers are the next move.
- `electron/media.ts` (547): the export render job went to
  `electron/exportRender.ts` and the failure results to
  `electron/mediaFailure.ts`. The PCM handlers (extract, read, release)
  are the next move.
- `lib/serializeTranscript.ts` (629): cue building went to
  `lib/captionCues.ts`; the binary document writers (DOCX, PDF) are the
  next natural move.
- `lib/previewPlayer.ts` (633): the preview's player, out of
  `hooks/useSequencePlayer.ts` (125), which keeps only the loop and the
  React glue. The decisions are in `lib/sequencePlayback.ts`, the picture
  handover's in `lib/pictureHandover.ts` and the early start's in
  `lib/preroll.ts`. The two elements' bookkeeping is in
  `lib/previewElements.ts`, the standby's picture (where it waits, when it
  goes on screen, the vsync estimate) in `lib/standbyPicture.ts`, the
  bridge's still over both (the export's first frame at a cut, and a switch
  the compositor makes should the page be held up) in
  `lib/pictureBridge.ts`, a speed change's handover in `lib/respeed.ts`, the
  early start's timer in `lib/prerollTimer.ts`, the retake audition in
  `lib/retakeAudition.ts`, what a stopped preview shows (the export's frame
  at the playhead) in `lib/stoppedFrame.ts` and its still over a start in
  `lib/stoppedStill.ts`. The element events (attach, play, pause, new
  media) are the next move.
- `lib/previewElements.ts` (675): the two elements' bookkeeping. What a
  hidden page's last frame shows on return (`pageHidden`, `pageShown`, the
  re-park just in time and the hidden tab's steps for it) and the early
  start (`startEarly`, `cancelEarly`, turning the element it leaves down)
  are the next moves.
- `lib/pictureHandover.ts` (612): the picture handover's decisions. The
  bridge's (`bridgeFrame`, `bridgeOver`, `frameNumber`) and the
  compositor's deadline (`pictureDeadline`) are the next move.
