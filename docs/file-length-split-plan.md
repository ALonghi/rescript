# Split plan for the grandfathered files

Six files were over the 750-line limit when the rule in
[CLAUDE.md](../CLAUDE.md#file-length-no-source-file-over-750-lines) landed.
They're grandfathered in `scripts/file-length-baseline.json`: they may shrink
but never grow. This document proposes how to break each one up by
responsibility, so the work can be picked up one file at a time.

**When:** after the in-flight feature branches (`t3/project-file-export-import`,
`t3/captions-burn-in`, `t3/remove-retakes`) have merged. They edit
`lib/store.ts`, `components/ExportDialog.tsx`, `components/ProjectLibrary.tsx`,
`components/Timeline.tsx` and the transcript UI, so splitting those files
earlier would turn every rebase into a conflict.

**How:** one file per PR, as a pure move. Don't change behavior in the same
PR. Keep the public import path (`@/lib/store`, `@/lib/align`,
`@/components/Timeline`, …) so callers don't change. Run
`bun scripts/check-file-length.mjs --tighten` at the end to drop the file
from the baseline. Line ranges below are as of the commit that added this plan.

The names are proposals. If the code says otherwise once you're in it, follow
the code.

---

## `workers/transcription.worker.ts` (1453 lines)

It's the message router, the live-progress throttle, the model registry for
four model families, VAD, two ASR pipelines, forced alignment and diarization,
all in one file. Move it to a `workers/transcription/` folder:

| Module | Responsibility | From (approx.) |
| --- | --- | --- |
| `workers/transcription.worker.ts` | Entry point: ORT/env setup, `self.onmessage`, error mapping (network / GPU reset). | 1–105, 1409–1453 |
| `workers/transcription/post.ts` | `post`, the coalescing live updates (`postLive`, `postPartial`, `flushLive`, `cancelLive`). | 151–227 |
| `workers/transcription/asrModels.ts` | `ModelManager` registry, `servedLocally`, CrisperWhisper prompt-token fix, `getAsr`, WebGPU→WASM fallback, `releaseAsr`. | 228–255, 400–615 |
| `workers/transcription/parakeet.ts` | Parakeet cache probe, model definition, `getParakeet`, `wordsFromParakeet`, `runParakeet`. | 256–399, 1066–1208 |
| `workers/transcription/speech.ts` | Silero VAD loading and speech-segment detection (`getVad`, `speechFramesWithSilero`, `segmentsOrFull`, `detectSpeechSegments`). | 626–718 |
| `workers/transcription/alignment.ts` | Aligner registry, `ctcEmission`, `forceAlign`, `refineWordTimestamps`. | 527–557, 807–987 |
| `workers/transcription/diarization.ts` | `getDiarizer`, `diarize`, `assignSpeakers`, `finishWithDiarization`. | 616–625, 778–806, 988–1065, 1109–1122 |
| `workers/transcription/whisper.ts` | `wordsFromChunks` and `runWhisper` (segment jobs, batching, timestamp mapping). | 719–777, 1208–1408 |

Module-level singletons (`vadPromise`, `diarizerPromise`, the `ModelManager`s)
move with their getters. They're still one instance per worker, because a
worker bundle evaluates each module once. `assignSpeakers` and
`wordsFromChunks` are pure and could move to `lib/` with tests.

## `lib/store.ts` (1201 lines)

One `create()` call holds media loading, project open/remove, pipeline status,
transcript and speakers, edits and selection, undo/redo, playback and export.
Split it into slices (see the pattern in CLAUDE.md) under `lib/store/`, with
`lib/store/index.ts` re-exporting `useEditorStore` so `@/lib/store` keeps
working:

| Module | Responsibility |
| --- | --- |
| `lib/store/types.ts` | `EditorState` (intersection of the slice types), `ExportResult`, `PendingTranscript`, `PlaybackRateNudge`, `HomeNotice`. |
| `lib/store/history.ts` | Pure undo helpers: `snapshotOf`, `snapshotsEqual`, `pushHistory`, `MAX_UNDO_STEPS`, `maxId`, and `pushEdit` taking `get`/`set`. |
| `lib/store/autosave.ts` | `registerAutosaveScheduler` / `bumpAutosave` (the lazy hook into `lib/autosave.ts`). |
| `lib/store/mediaSlice.ts` | `videoFile`, `mediaUrl`, `mediaKind`, `duration`, `waveform`, `hasAudio`, `projectId`, `saveError`, `homeNotice`; `loadVideo`, `openProject`, `removeProject`, `setDuration`, `setAudio`; resource release (`releaseMediaResources`, `disposeExportResult`). |
| `lib/store/pipelineSlice.ts` | `source`, `transcriptLanguage`, `pendingTranscript`, `status`, `progress`, `partialText`, `error`, `skipTranscription` and their setters. |
| `lib/store/transcriptSlice.ts` | `words`, `speakers`; `setWords`, `importWords`, and the speaker actions (`renameSpeaker`, `addSpeaker`, `reassignWordsToSpeaker`, `changeTurnSpeaker`, `moveSpeakerLabel`, `replaceSpeakerInProject`, `removeSpeakerFromProject`). |
| `lib/store/editsSlice.ts` | Cuts and corrections: `deleteWords`, `restoreWords`, `cutRanges`, `restoreRanges`, `deleteSelectedClip`, `restoreSelectedCut`, `correctWords`, `adjustWordBounds`, `splitAtPlayhead`, `removeSceneBoundary`, `trimEdge`, `toggleShowDeleted`. |
| `lib/store/selectionSlice.ts` | `selectedClipIndex`, `selectedCutIndex`, `selectedWordIds` and setters. |
| `lib/store/historySlice.ts` | `past`, `future`, `gestureActive`; `beginGesture`, `endGesture`, `undo`, `redo`. |
| `lib/store/playbackSlice.ts` | `currentTime`, `playing`, `videoEl`, `playbackRate`, `playbackRateNudge`; `seekTo`, `setPlaybackRate`, `stepPlaybackRate`, `togglePlayback`. |
| `lib/store/exportSlice.ts` | `exportResult`, `exportOpen`; setters. |
| `lib/store/preferences.ts` | `hydrateModelPreference`, `hydratePlaybackRatePreference`, `hydrateTranscriptLanguagePreference`. |
| `lib/store/index.ts` | `create()` combining the slices, plus `reset` (it touches every slice). |

`t3/remove-retakes` adds retake state to the store. Rebase that onto the split
as its own `retakesSlice.ts`.

## `components/ProjectLibrary.tsx` (1152 lines)

The main component (lines 124–741) does list loading, thumbnail backfill,
search/sort/view state, open and delete flows, a context menu with keyboard
navigation, and the layout. Ten presentational subcomponents follow it.
Proposed `components/projectLibrary/` folder:

| Module | Responsibility |
| --- | --- |
| `components/ProjectLibrary.tsx` | Layout: header, toolbar, list or grid, empty states. Composes the hooks below. |
| `components/projectLibrary/useProjectList.ts` | Projects + storage usage, debounced refresh on `onProjectsChanged`, the "now" ticker, thumbnail backfill, search/sort filtering (`visible`). |
| `components/projectLibrary/useProjectActions.ts` | `open` / `remove` (the opening guard, reserved height while a row collapses, focus restore). |
| `components/projectLibrary/useProjectMenu.ts` | Menu state, point anchoring, close on blur, arrow/Home/End keyboard handling. |
| `components/projectLibrary/ProjectItems.tsx` | `ProjectCard`, `ProjectRow`, `ProjectName`, `ProjectThumb`, `PlaceholderWaveform`, `BusyOverlay`, `MoreButton`. |
| `components/projectLibrary/LibraryControls.tsx` | `ViewButton`, `MenuItem`, `Callout`, `EmptyState`. |
| `components/projectLibrary/format.ts` | `Formatters` (relative time, sizes, counts), `afterPaint`, `pointAnchor`. |

## `components/Timeline.tsx` (1071 lines)

One component holds the canvas painter, zoom/scroll/viewport state, the
pointer drag state machine, transport controls and the DOM overlays. Proposed
`components/timeline/` folder:

| Module | Responsibility | From (approx.) |
| --- | --- | --- |
| `components/Timeline.tsx` | Reads the store, derives clips/keeps/splits, composes the pieces. | 99–170, 580–608 |
| `components/timeline/constants.ts` | Lane heights, zoom limits, tick steps, hover radii. | 47–66 |
| `components/timeline/paintTimeline.ts` | Pure canvas drawing (`paintTimeline(ctx, view, data, theme)`, `roundRectPath`). It doesn't need React, so it can be tested. | 67–88, 197–358 |
| `components/timeline/useTimelineViewport.ts` | Size via `ResizeObserver`, zoom, scroll, wheel/pinch zoom, follow-playhead auto-scroll, `pps`, `timeFromClientX`. | 133–196, 359–432 |
| `components/timeline/useTimelineDrag.ts` | `DragKind`, pointer move/leave/up, background scrub, word drag, trim drag, hover state. | 89–98, 433–579 |
| `components/timeline/TimelineTransport.tsx` | Play/skip buttons, time readout, speed control. | 609–~820 |
| `components/timeline/TimelineOverlays.tsx` | Split markers, selected cut outline, trim handles, word-bar chips. | ~820–1068 |

## `components/ExportDialog.tsx` (932 lines)

It's a tabbed dialog whose four tabs (video, audio, transcript, timeline)
render inline, with three export flows (media render, save/reveal, text and
timeline downloads) as callbacks in the same component. Proposed
`components/exportDialog/` folder:

| Module | Responsibility |
| --- | --- |
| `components/ExportDialog.tsx` | Dialog shell, tab list, active-tab fallback rules, footer. |
| `components/exportDialog/options.ts` | Format and resolution tables, `DOC_FORMATS`, `SUBTITLE_FORMATS`, `TIMELINE_HELP_KEY`, `revealLabelKey`. |
| `components/exportDialog/useMediaExport.ts` | `startMediaExport`, `saveFileExport`, progress, engine, error, `clearMediaExport` (video and audio). |
| `components/exportDialog/useDocumentExport.ts` | `exportText` and `exportTimeline` (transcript and NLE timeline downloads). |
| `components/exportDialog/VideoOptions.tsx`, `AudioOptions.tsx`, `TranscriptOptions.tsx`, `TimelineOptions.tsx` | One tab's controls each. |
| `components/exportDialog/ExportResultPanel.tsx` | The finished-render panel (reveal/save buttons, stats). |
| `components/exportDialog/parts.tsx` | `Stat`, `OptionGroup`. |

`t3/captions-burn-in` adds caption options to the video tab, so they'd land in
`VideoOptions.tsx` (or a `CaptionOptions.tsx` beside it).

## `lib/align.ts` (827 lines)

A pure module, but it holds four stages of the speech-alignment pipeline.
Split by stage into `lib/align/`, with `lib/align/index.ts` keeping the
`@/lib/align` exports:

| Module | Responsibility | From (approx.) |
| --- | --- | --- |
| `lib/align/envelope.ts` | `speechEnvelope`, high-band filter, `percentile`, `ENVELOPE_HOP_S`. | 70–188 |
| `lib/align/lag.ts` | Global offset: `estimateLagFromEnvelope`, `speechEdgesFromFrames`, pause landmarks, `estimateSpeechLag`. | 189–422 |
| `lib/align/anchors.ts` | Drift correction: `refineOnsets`, `buildSpeechAnchors`, `correctionAt`. | 423–600 |
| `lib/align/words.ts` | Word-level fixes: `snapWordsToSpeech`, `normalizeWords`, `repairCollapsedWords`, `syllableCount`. | 601–751 |
| `lib/align/index.ts` | `AlignOptions`, `alignWordsToSpeech` (composes the stages), `applyAlignLead`, re-exports. | 35–69, 752–827 |

`tests/align-test.ts` imports from `../lib/align`, which resolves to `lib/align/index.ts`, so it keeps working unchanged.
