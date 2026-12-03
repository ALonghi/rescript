# Split plan for the grandfathered files

Six files were over the 750-line limit when the rule in
[CLAUDE.md](../CLAUDE.md#file-length-no-source-file-over-750-lines) landed.
They're grandfathered in `scripts/file-length-baseline.json`: they may shrink
but never grow. This document proposes how to break each one up, so the work
can be picked up one file at a time.

**Status:** `lib/align.ts` and `workers/transcription.worker.ts` are split
(their sections below say what landed and what's left). The store and the
three components are still to do.

## Principles

The goal isn't six smaller files. It's modules that each do one job behind a
small interface. Each split below says what the new **modules** are, what
their **interface** is (everything a caller has to know: signature,
invariants, error behavior), and where that interface is tested. The rules
applied throughout:

- **Deep, not shallow.** Each module should hide a lot of behavior behind a
  small interface. Check every new file with the deletion test: if deleting
  it would just move its few lines back into the caller, it's a pass-through
  and shouldn't exist. That rules out a `useXxx` hook that only forwards two
  callbacks, a one-setter store slice, and grab-bags such as `parts.tsx`,
  `utils.ts` or `helpers.ts`.
- **The interface is the test surface.** Pull decisions out into pure
  functions (tab fallback, hit-testing, undo bookkeeping) so tests can call
  them without React, zustand or ONNX. If a test has to import a module's
  internals, the module is the wrong shape.
- **A seam needs two adapters.** Inject a dependency (a port) only where
  something really varies. The transcription pipeline has two ASR engines and
  needs fake models in tests, so it gets ports. Most of the other splits are
  plain moves.
- **Locality.** Code that has to agree with itself lives in one place: the
  canvas painter and the pointer hit-testing share one geometry module, and
  every store slice owns its initial state, so `reset` can't forget a field.

## Ground rules for each split

- One file per PR. Keep it a pure move: no behavior change in the same PR.
- Keep public import paths (`@/lib/store`, `@/lib/align`,
  `@/components/Timeline`, …) so callers don't change. Use a folder whose
  `index.ts` re-exports the interface, and nothing internal.
- Finish with `bun scripts/check-file-length.mjs --tighten`. Once the file is
  at 750 lines or fewer, that drops its entry from the baseline.
- Line ranges are as of the commit that added this plan, and are approximate.
  The names are proposals: if the code argues otherwise once you're in it,
  follow the code.

## Order

| When | File | Why then |
| --- | --- | --- |
| Done | `lib/align.ts` | No in-flight branch touches it. Pure code with tests already in place. |
| Done (step 1 of 2) | `workers/transcription.worker.ts` | No in-flight branch touches it. Step 2, the pipeline with ports, is follow-up work. |
| After the three feature branches merge | `lib/store.ts` | All three branches add store state (see below). |
| After `t3/captions-burn-in` merges | `components/ExportDialog.tsx` | Captions adds options to the video tab. |
| After `t3/remove-retakes` merges | `components/Timeline.tsx` | Retake review touches the timeline and transcript UI. |
| After `t3/project-file-export-import` merges | `components/ProjectLibrary.tsx` | Import UI is likely to land near the library. |

## In-flight branches

Three branches were over the limit as written. Their agents were asked to
restructure as follows before merging, consistent with this plan:

| Branch | Problem | Asked to |
| --- | --- | --- |
| `t3/remove-retakes` | `lib/store.ts` 1201 → 1415; new `lib/retakes.ts` at 821 | Move retake review state into `lib/store/retakesSlice.ts`; move the undo-history helpers into `lib/store/history.ts`; split `lib/retakes.ts` into `lib/retakes/{wordLists,tokens,detectors,index}.ts`. |
| `t3/captions-burn-in` | `lib/store.ts` 1201 → 1238; `ExportDialog.tsx` 932 → 945 | Move caption state into `lib/store/captionsSlice.ts`; move the export-resource helpers into `lib/store/exportResult.ts`; move the format tables into `components/exportDialog/options.ts`; put caption controls in their own component. |
| `t3/project-file-export-import` | `electron/main.ts` 743 → 768 (not grandfathered) | Move `app://` static serving into `electron/appProtocol.ts`. |

So by the time the store split starts, `lib/store/` should already hold two
slices and two helper modules in the shape described below. Check what
actually landed before starting.

---

## `lib/align.ts` (827 lines): done

Split as proposed, plus `edges.ts` for the VAD edges and the binary-search
lookups that the lag, anchor and word stages share, and `options.ts` for
`AlignOptions`. `index.ts` also re-exports the `SpeechEnvelope` type, because
`lib/forcedAlign.ts` takes one. What follows is the original proposal.

**What's tangled:** four stages of speech alignment in one file. Its
production interface is already small: the worker uses `alignWordsToSpeech`,
`applyAlignLead`, `ALIGN_LEAD_S` and `speechEnvelope`. But `tests/align-test.ts`
imports nine internal stage functions through the same path, so the module's
interface looks far wider than it is.

**Split** into `lib/align/`:

| Module | Interface | From |
| --- | --- | --- |
| `lib/align/envelope.ts` | `speechEnvelope(audio, sampleRate) → SpeechEnvelope`, `ENVELOPE_HOP_S`. Hides the high-band filter and percentile normalization. | 70–188 |
| `lib/align/lag.ts` | `estimateSpeechLag(...)`, `estimateLagFromEnvelope(...)`, `speechEdgesFromFrames(...)`: one global offset between transcript and audio. Hides the landmark vote and the mask-overlap fallback. | 189–422 |
| `lib/align/anchors.ts` | `refineOnsets`, `buildSpeechAnchors`, `correctionAt`: drift correction along the file. | 423–600 |
| `lib/align/words.ts` | `snapWordsToSpeech`, `repairCollapsedWords`: word-level fixes. Hides `normalizeWords` and `syllableCount`. | 601–751 |
| `lib/align/index.ts` | **The interface:** `AlignOptions`, `alignWordsToSpeech`, `applyAlignLead`, `ALIGN_LEAD_S`, plus `speechEnvelope` re-exported for the worker. Nothing else. | 35–69, 752–827 |

**Tests:** split `tests/align-test.ts` the same way. The end-to-end cases go
through `@/lib/align`, and the stage cases import the stage module they test
(`../lib/align/lag`). Each stage is then tested through its own interface,
not by reaching past the index.

## `workers/transcription.worker.ts` (1453 lines): step 1 done

**Step 1 (done) was a verbatim move.** The entry file (about 80 lines) routes
the request and maps errors. `workers/transcription/` holds `setup.ts`
(runtime env, imported first), `progress.ts`, `asrModels.ts`, `speech.ts`,
`alignment.ts`, `diarization.ts`, `whisper.ts` and `parakeet.ts`.
`wordsFromChunks` and `wordsFromParakeet` moved to `lib/asrWords.ts`, and
`assignSpeakers` to `lib/diarize.ts`. All three are now tested in
`tests/asr-words-test.ts`. The only code change was a `currentAsrDevice()`
getter in place of a mutable module-level `let` read from two modules.

**Step 2 (to do)** is the pipeline with ports described below. It deduplicates
`runWhisper` and `runParakeet` and makes the orchestration testable. It
restructures control flow rather than moving it, so it needs a manual run in
the browser (Whisper and Parakeet, on WebGPU and on WASM) before it merges.
The step 1 modules map onto it directly: `asrModels`, `speech`, `alignment`
and `diarization` become the `ModelPorts` adapter, `progress` becomes the
`ProgressSink`, and `whisper` / `parakeet` become the two engines.
`segmentsOrFull` is still in `speech.ts`. What follows is the original
proposal.

**What's tangled:**
- Message routing and the live-progress throttle.
- A model registry for five model families: Whisper, Parakeet, Silero VAD,
  pyannote and the CTC aligners.
- Two near-duplicate pipelines. `runWhisper` and `runParakeet` each repeat
  "warm diarizer and aligner → VAD → transcribe → refine timestamps →
  diarize".

All of it hangs off module-level singletons, so none of the orchestration is
tested: the pure pieces in `lib/` are, but the order of steps, the fallbacks
and the progress reporting aren't.

**Split:** a pipeline module with real seams, plus the worker as a thin
adapter.

| Module | Interface |
| --- | --- |
| `workers/transcription/pipeline.ts` | **`transcribe(audio, { duration, language }, deps) → Promise<Word[]>`**, where `deps = { engine: AsrEngine, models: ModelPorts, progress: ProgressSink }`. It owns the shared sequence: warm-up, speech detection, the engine run, timestamp refinement (`forceAlign` batches), diarization with a single-speaker fallback when it fails, and `cleanTranscript`. This is where the depth is. |
| `workers/transcription/engines.ts` | The `AsrEngine` port: `{ load(); transcribe(audio, segments, { onPartial, onProgress }) → Word[]; fallbackToWasm?() }`. Its two adapters are `whisperEngine` (segment jobs, 29 s chunking, WebGPU→WASM retry, `wordsFromChunks`; about lines 719–777 and 1208–1408) and `parakeetEngine` (about lines 1066–1208). Two engines make this a real seam. |
| `workers/transcription/models.ts` | The `ModelPorts` adapter backed by `weightlift`: `getAsr`, `getParakeet`, `getVad`, `getDiarizer`, `getAligner`, `releaseAsr`. Hides `servedLocally`, the Parakeet cache probe, the CrisperWhisper prompt-token fix, the singleton promises and the device choice (lines 228–655 and 778–845). Tests use an in-memory fake that returns canned emissions and segments. |
| `workers/transcription/progress.ts` | The `ProgressSink` adapter over `postMessage`: `report(msg)`, `reportLive(msg)`, `reportPartial(text)`, `cancelPending()`. Hides the coalescing timer and the tail trimming (lines 151–227). Tests use an array collector. |
| `workers/transcription.worker.ts` | ORT/env setup, `self.onmessage`, building the real deps, error mapping (network → `error.modelDownload`, device lost → `error.gpuReset`). About 120 lines. |

Move the pure mapping functions into the `lib/` modules that already own their
domain, and test them there: `assignSpeakers` to `lib/diarize.ts`,
`segmentsOrFull` to `lib/vad.ts`, and `wordsFromChunks` / `wordsFromParakeet`
to a new `lib/asrWords.ts`.

**New test** (`tests/transcribe-pipeline-test.ts`): drive `transcribe()` with
a fake engine, fake models and a collecting progress sink. Assert the progress
order, the single-speaker fallback when diarization throws, the WebGPU→WASM
retry, and that nothing is reported after completion. None of this can be
tested today.

## `lib/store.ts` (1201 lines)

**What's tangled:** one `create()` call holds media and project lifecycle,
pipeline status, transcript and speakers, edits, selection, undo/redo,
playback and export. Undo bookkeeping (snapshot cap, gesture coalescing,
dropping empty gestures, clearing selection) is spread across `pushEdit`,
`beginGesture`, `endGesture`, `undo` and `redo`. Initial state is written out
three times (the initializer, `reset`, and parts of `loadVideo`/`openProject`),
so each new field has to be added in all three places. Both feature branches
had to.

**Slice convention** (also in CLAUDE.md, and already used by the captions and
retakes slices): each `lib/store/<name>Slice.ts` exports

- `type XSlice`: its fields and actions;
- `X_INITIAL`: its initial field values;
- `createXSlice(deps) → StateCreator<EditorState, [], [], XSlice>`, with
  dependencies such as `onChange` (autosave) passed in rather than imported,
  so there's no runtime import cycle with the store.

`EditorState` is the intersection of the slice types, declared in
`lib/store/types.ts`.

| Module | Interface |
| --- | --- |
| `lib/store/history.ts` | **Pure edit history.** It takes state and returns the partial update, with no zustand: `commitEdit(s, next)`, `beginGesture(s)`, `endGesture(s)`, `undo(s)`, `redo(s)`, plus `HISTORY_INITIAL`. It hides `MAX_UNDO_STEPS`, snapshotting, gesture coalescing, dropping empty gestures and clearing selection. The store's history actions become `set(undo(get())); onChange()`. This is the deepest module in the split. Retakes starts it with the snapshot helpers. |
| `lib/store/projectSlice.ts` | Media and project lifecycle: `videoFile`, `mediaUrl`, `mediaKind`, `duration`, `waveform`, `hasAudio`, `projectId`, `saveError`, `exportResult`; `loadVideo`, `openProject`, `removeProject`, `setDuration`, `setAudio`, `setExportResult`. `loadVideo` and `openProject` reset other slices by spreading their `*_INITIAL`. `exportResult` lives here because it's freed together with the media (`lib/store/exportResult.ts`, which captions starts). |
| `lib/store/pipelineSlice.ts` | `source`, `transcriptLanguage`, `pendingTranscript`, `status`, `progress`, `partialText`, `error`, `skipTranscription` and their setters. |
| `lib/store/transcriptSlice.ts` | `words`, `speakers`; `setWords`, `importWords`, and the speaker actions. Each action calls the pure functions in `lib/speakers.ts` and commits through `history.commitEdit`. |
| `lib/store/editsSlice.ts` | Cuts, corrections, trims, scene splits **and selection**. The undo code clears selection and edits change it, so a separate selection slice would be a shallow pass-through. Calls the pure functions in `lib/edits.ts`. |
| `lib/store/playbackSlice.ts` | `currentTime`, `playing`, `videoEl`, `playbackRate`, `playbackRateNudge`; `seekTo`, `setPlaybackRate`, `stepPlaybackRate`, `togglePlayback`. |
| `lib/store/captionsSlice.ts`, `lib/store/retakesSlice.ts` | Arriving with the feature branches. |
| `lib/store/preferences.ts` | `hydrateModelPreference`, `hydratePlaybackRatePreference`, `hydrateTranscriptLanguagePreference`. |
| `lib/store/index.ts` | `create()` composing the slices, `registerAutosaveScheduler` / `bumpAutosave` (passed to slices as `onChange`), view flags too small to deserve a slice (`exportOpen`, `homeNotice`), and `reset` as one spread of every `*_INITIAL`. It re-exports what callers import today. |

**Tests:** `tests/store-history-test.ts` exercises `history.ts` directly:
coalescing, the cap, empty-gesture drop and redo after undo. The slices keep
being tested the way the project tests do now, through `useEditorStore.getState()`.

## `components/Timeline.tsx` (1071 lines)

**Already out:** `components/timeline/` holds `geometry.ts` (lane heights
only so far), `paintTimeline.ts` with the waveform as heard in
`heardWaveform.ts`, the retake overlay (`TimelineRetakeMarkers.tsx`), the
audio tools in `audio/` (each volume change's marks, their popover and the
toolbar control, with the marks' layout in `audioMarks.ts`),
`TimelineTransport.tsx` with play/skip, the speed control and the time
readout, `TimelineZoom.tsx` with the zoom buttons and the scroll-to-zoom
hint, and `useTimelineViewport.ts` (size, zoom, scroll, wheel/pinch and
following the playhead; it returns `pps` and `scrollLeft` rather than a
`timelineScale` for now). That took `Timeline.tsx` under the limit (713
lines) and off the baseline; the rest of this plan still applies.

**What's tangled:** one component is the canvas painter (lines 197–358), the
viewport (size, zoom, scroll, wheel, follow-playhead), the pointer drag state
machine, the transport bar and four DOM overlays. Time↔pixel math and "what's
under the cursor" are computed separately by the painter, the pointer
handlers and the overlays (`pps` conversions appear on 28 lines).

| Module | Interface |
| --- | --- |
| `components/timeline/geometry.ts` | **Pure, shared by every piece below.** `timelineScale(duration, width, zoom) → { pps, totalWidth, xOf(t), timeAt(x) }`, `tickStep(pps)`, and `hitTest(t, pps, { clips, cuts, splits }) → { clipIndex, cutIndex, splitId }`. It also holds the layout constants (lane heights, zoom limits, hover radii). Painting and pointer handling can no longer disagree about where things are. |
| `components/timeline/paintTimeline.ts` | `paintTimeline(ctx, scene)`, where `scene` is plain data (scale, scroll, waveform, words, clips, cuts, selection, hover, theme). No React. Includes `roundRectPath`. |
| `components/timeline/drag.ts` | Pure drag state machine: `DragKind`, `startDrag(...)`, `dragTo(drag, t) → EditorCommand` (seek / adjust word / trim, clamped). |
| `components/timeline/useTimelinePointer.ts` | Applies `drag.ts` and `hitTest` to pointer events and the store: hover state, `onPointerDown/Move/Leave`, `endDrag`. |
| `components/timeline/useTimelineViewport.ts` | Size (`ResizeObserver`), zoom, scroll, wheel/pinch, follow-playhead auto-scroll. Returns a `timelineScale` and `scrollLeft`. |
| `components/timeline/TimelineTransport.tsx` | Play/skip, time readout, speed control (about lines 609–820). |
| `components/timeline/TimelineOverlays.tsx` | The DOM layer over the canvas: split markers, selected-cut outline, trim handles, word-bar chips (about lines 820–1068). |
| `components/Timeline.tsx` | Reads the store, derives clips/keeps/splits, composes the pieces. |

**Tests:** `tests/timeline-geometry-test.ts` covers scale round-trips, tick
steps, hit-testing at edges and the split-marker radius, plus `drag.ts`
clamping. The painter needs no test of its own, since its decisions now live
in `geometry.ts`.

## `components/ExportDialog.tsx` (932 lines): within the limit

The transcript, timeline and chapters tabs are their own components
(`components/exportDialog/TranscriptTab.tsx`, `TimelineTab.tsx`,
`ChaptersTab.tsx`), each owning its settings, which took the dialog to 565
lines and off the baseline. The video and audio tabs, `useMediaExport` and
the result panel below are still to come. What follows is the original
proposal.

**What's tangled:** the dialog shell plus four tabs rendered inline, whose
settings all live as state in the top component (`videoFormat`,
`textFormat`, `includeTimestamps`, `shortCues`, `timelineFrameRate`, …).
Decision logic is buried in render code: the 13-line nested ternary that
picks the active tab, which transcript toggles apply to which format, file
naming, and the AAF clip cap. Then there's the render job with its
stale-project guard and native/blob result handling.

| Module | Interface |
| --- | --- |
| `components/exportDialog/exportRules.ts` | **Pure decisions:** `resolveExportTab(requested, { isAudioProject, hasAudioTrack, hasWords })`, `exportFileName(baseName, tab, format)`, `transcriptToggles(format) → { timestamps, shortCues, speakerLabels }`, `timelineNeeds(format, project) → { frameRate, overClipCap }`. Includes the format tables (captions starts them as `options.ts`; rename or fold in). |
| `components/exportDialog/useMediaExport.ts` | `{ start(request), save(fileName), progress, engine, saving, error }`. Hides the "project swapped mid-render" guard, freeing the previous result, native vs blob results, and error reporting. Used by the video and audio tabs. |
| `components/exportDialog/VideoTab.tsx`, `AudioTab.tsx`, `TranscriptTab.tsx`, `TimelineTab.tsx` | Each tab **owns its own settings state** and its action. Transcript and timeline downloads are a few lines over `lib/` calls, so they stay in their tab rather than in a pass-through hook. Caption controls (from `t3/captions-burn-in`) sit inside `VideoTab`. |
| `components/exportDialog/MediaExportResult.tsx` | The finished-render panel: stats, reveal, save. Takes `Stat` with it. |
| `components/exportDialog/OptionGroup.tsx` | The segmented option picker shared by the tabs. |
| `components/ExportDialog.tsx` | Dialog shell, tab list (via `resolveExportTab`), shared error line. |

**Tests:** `tests/export-rules-test.ts` covers the tab fallbacks for
audio-only and wordless projects, file names, toggles per format, and the AAF
cap.

## `components/ProjectLibrary.tsx` (1152 lines)

**What's tangled:** lines 124–741 mix the data model with the view:
- **Data model:** loading, the `onProjectsChanged` subscription with debounce
  and a latest-request guard, the "now" ticker, thumbnail backfill, and
  persisted sort and view.
- **Actions:** opening with a re-entry guard, and removing with focus
  restore.
- **Context menu:** anchoring, focus on open, close on blur, and arrow/Home/End
  keyboard handling.
- **Layout.**

Ten presentational subcomponents follow. Filtering and sorting are already
pure (`lib/projectLibrary.ts`).

| Module | Interface |
| --- | --- |
| `components/projectLibrary/useProjectLibrary.ts` | `{ projects, visible, storage, now, query, setQuery, sort, setSort, view, setView, open(id), remove(project), openingId }`. Hides the subscription, debounce, stale-refresh guard, thumbnail backfill and preference persistence. One deep hook rather than separate list and action hooks, because `remove` and `open` depend on the list's refresh. |
| `components/projectLibrary/useProjectMenu.ts` | `{ menu, openMenu(project, trigger, point?), closeMenu(returnFocus), panelProps }`. Hides point anchoring, focus-first-item, close on blur and closing when the project disappears, plus the roving keyboard focus. |
| `components/projectLibrary/projectLabels.ts` | `projectLabels(locale, t, now) → { edited, created, tooltip, kind, count }`: the `Formatters` and `countLabel` logic, pure and testable. |
| `components/projectLibrary/ProjectCard.tsx`, `ProjectRow.tsx` | The two item layouts, with `ProjectName`, `ProjectThumb`, `PlaceholderWaveform`, `BusyOverlay` and `MoreButton` next to the one that uses them, or shared from `ProjectThumb.tsx`. |
| `components/projectLibrary/ProjectMenu.tsx` | The menu panel and `MenuItem`. |
| `components/ProjectLibrary.tsx` | Layout: header, toolbar (search, sort, `ViewButton`), notices (`Callout`), the list or grid, `EmptyState`. Reserved height while searching stays here because it's layout. |

**Tests:** `projectLabels` (just-now threshold, singular and plural) joins
`tests/project-library-test.ts`.
