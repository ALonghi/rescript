"use client";

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpFromLine,
  ChevronLast,
  Eye,
  EyeOff,
  Merge,
  Pencil,
  RotateCcw,
  Scissors,
  VolumeOff,
  X,
} from "lucide-react";
import { FloatingPortal } from "@floating-ui/react";
import { useEditorStore } from "@/lib/store";
import { isDisfluencyPlaceholder } from "@/lib/disfluencies";
import TranscriptToolsMenu from "./TranscriptToolsMenu";
import CaptionsMenu from "./captions/CaptionsMenu";
import AudioMenu from "./audio/AudioMenu";
import { SelectionVolumeButton, SelectionVolumePopover } from "./audio/SelectionVolume";
import { audioWordClasses, audioWordTitle, type LevelStep, type WordVolume } from "./audio/wordMarks";
import {
  isTranscriptFile,
  parseTranscriptFile,
  TRANSCRIPT_ACCEPT,
} from "@/lib/parseTranscript";
import type { Word } from "@/lib/types";
import TranscriptScrollIndicator from "./TranscriptScrollIndicator";
import TranscriptTextLayer from "./TranscriptTextLayer";
import SpeakerLabel, {
  SelectionSpeakerButton,
  SelectionSpeakerPopover,
} from "./SpeakerLabel";
import {
  getActiveSceneBoundaries,
  getKeepRanges,
  isWordCutOut,
  mapSplitsToWords,
} from "@/lib/edits";
import { useTranscriptSelection } from "@/hooks/useTranscriptSelection";
import { useTranscriptPlayheadFollow } from "@/hooks/useTranscriptPlayheadFollow";
import { useWordAnchorFloating } from "@/hooks/useWordAnchorFloating";
import { useCutRanges } from "@/hooks/useCutRanges";
import { findActiveWordId, groupWordsBySpeaker } from "@/lib/transcript";
import { isInModalDialog, isTypingTarget } from "@/lib/keyboard";
import { useI18n } from "./I18nProvider";
import { localizeRuntimeMessage } from "@/lib/i18n";
import RetakeReviewPanel from "./retakes/RetakeReviewPanel";
import { RETAKE_KEEP_UNDERLINE, retakeWordClass, underlinesOwnText } from "./retakes/retakeStyles";
import { useRetakeTranscriptMarks } from "@/hooks/useRetakeTranscriptMarks";
import { useAudioTranscriptMarks } from "@/hooks/useAudioTranscriptMarks";
import { selectPlacedInsertions } from "@/lib/editPlan";
import { END_OF_TRANSCRIPT, mapPausesToWords, type PlacedInsertion } from "@/lib/insertions";
import TranscriptCopyMark from "./TranscriptCopyMark";
import TranscriptPauseMark from "./TranscriptPauseMark";

/** A pause or a copy the edit plays, where it plays in the transcript. */
const insertionMark = (p: PlacedInsertion) =>
  p.fill.kind === "range" ? <TranscriptCopyMark key={`copy-${p.id}`} copy={p} /> : <TranscriptPauseMark key={`pause-${p.id}`} pause={p} />;

const WordSpan = memo(function WordSpan({
  word,
  cutOut,
  active,
  retake,
  underlineText,
  volume,
  level,
  volumeEnd,
  onClick,
}: {
  word: Word;
  /** True when the word is removed from the edited media (deleted or covered by a cut). */
  cutOut: boolean;
  active: boolean;
  /** Retake review highlight (see retakeWordClass), while the review is open. */
  retake?: string;
  /** Last word of a kept take: its text carries the underline, not its space. */
  underlineText?: boolean;
  /** Volume set on the word, and leveling's step while the audio panel is open (audio/wordMarks). */
  volume?: WordVolume;
  level?: LevelStep;
  /** Last word of a run at one volume: its text carries the underline. */
  volumeEnd?: boolean;
  onClick: (word: Word, el: HTMLElement) => void;
}) {
  const { t } = useI18n();
  const placeholder = isDisfluencyPlaceholder(word.text);
  const audio = cutOut || retake ? null : audioWordClasses(volume, level, !!volumeEnd, active);
  const textClass = underlineText && !cutOut ? RETAKE_KEEP_UNDERLINE : audio?.text;
  // The trailing space lives inside the span so that selection and deletion
  // highlights are continuous across words instead of breaking at each gap.
  return (
    <span
      data-wid={word.id}
      data-cut={cutOut ? "" : undefined}
      data-placeholder={placeholder ? "" : undefined}
      title={placeholder ? t("transcript.hesitation") : audio ? audioWordTitle(t, volume, level) : undefined}
      onClick={(e) => onClick(word, e.currentTarget)}
      className={`py-0.5 cursor-pointer transition-colors duration-75 ${cutOut
        ? "word-deleted bg-red-50 text-red-600 line-through decoration-red-300 dark:bg-red-950/40 dark:text-red-400 dark:decoration-red-800"
        : retake
          ? retake
          : active
            ? "bg-neutral-200/80 text-zinc-900 dark:bg-neutral-700/80 dark:text-zinc-50"
            : placeholder
              ? "font-medium text-amber-700/90 hover:bg-amber-50 dark:text-amber-400/90 dark:hover:bg-amber-950/40"
              : "text-zinc-800 hover:bg-neutral-50 dark:text-zinc-200 dark:hover:bg-neutral-800/60"
        } ${audio?.span ?? ""}`}
    >
      {textClass ? <span className={textClass}>{word.text}</span> : word.text}{" "}
    </span>
  );
});

/**
 * Descript-style edit boundary: the "|" between two clips created by a split.
 * Click it to join them back together (the inverse of Split / S).
 */
const SplitMarker = memo(function SplitMarker({
  boundaryId,
  onJoin,
}: {
  boundaryId: number;
  onJoin: (id: number) => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      title={t("transcript.joinSplit")}
      aria-label={t("transcript.joinClips")}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onJoin(boundaryId)}
      className="group relative mx-0.5 inline-flex h-4 w-2 cursor-pointer select-none items-center justify-center align-middle"
    >
      <span className="h-4 w-0.5 rounded-full bg-zinc-300 transition-colors group-hover:bg-zinc-600 dark:bg-zinc-600 dark:group-hover:bg-zinc-300" />
      <span className="pointer-events-none absolute -top-5 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-md bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-white opacity-0 transition-opacity group-hover:opacity-100 dark:bg-zinc-100 dark:text-zinc-900">
        <Merge size={9} />
        {t("transcript.joinClips")}
      </span>
    </button>
  );
});

export default function TranscriptPanel() {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const sceneBoundaries = useEditorStore((s) => s.sceneBoundaries);
  const duration = useEditorStore((s) => s.duration);
  const status = useEditorStore((s) => s.status);
  const progress = useEditorStore((s) => s.progress);
  const partialText = useEditorStore((s) => s.partialText);
  const error = useEditorStore((s) => s.error);
  const showDeleted = useEditorStore((s) => s.showDeleted);
  const toggleShowDeleted = useEditorStore((s) => s.toggleShowDeleted);
  const deleteWords = useEditorStore((s) => s.deleteWords);
  const restoreWords = useEditorStore((s) => s.restoreWords);
  const correctWords = useEditorStore((s) => s.correctWords);
  const importWords = useEditorStore((s) => s.importWords);
  const removeSceneBoundary = useEditorStore((s) => s.removeSceneBoundary);
  const selectedWordIds = useEditorStore((s) => s.selectedWordIds);
  const playing = useEditorStore((s) => s.playing);
  const activeWordId = useEditorStore((s) => findActiveWordId(s.words, s.currentTime));

  const cuts = useCutRanges();
  const cutOutIds = useMemo(() => {
    const ids = new Set<number>();
    for (const w of words) {
      if (isWordCutOut(w, cuts)) ids.add(w.id);
    }
    return ids;
  }, [words, cuts]);

  // Splits get a joinable edit boundary in the transcript, like the timeline's
  // marker. Splits at the edge of a skipped region are inert and hidden in both.
  // Pauses the edit adds sit in front of the word they come before (the next one shown).
  const placedPauses = useEditorStore(selectPlacedInsertions);
  const pausesBeforeWordId = useMemo(
    () => mapPausesToWords(showDeleted ? words : words.filter((w) => !cutOutIds.has(w.id)), placedPauses),
    [words, placedPauses, showDeleted, cutOutIds]
  );
  const splitBeforeWordId = useMemo(
    () =>
      mapSplitsToWords(
        words,
        getActiveSceneBoundaries(sceneBoundaries, getKeepRanges(cuts, duration))
      ),
    [sceneBoundaries, cuts, duration, words]
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [correcting, setCorrecting] = useState<{ ids: number[] } | null>(null);
  const [correctText, setCorrectText] = useState("");
  // A picker working on the selection in place of the toolbar.
  const [picker, setPicker] = useState<{ kind: "speaker" | "volume"; ids: number[] } | null>(null);
  // Mirrors Correct / Speaker pickers so selection handlers freeze highlights.
  const freezeSelectionRef = useRef(false);
  // Correct opened from the screen-reader textarea hands focus back on close.
  const correctReturnFocusRef = useRef<HTMLElement | null>(null);

  const {
    selection,
    clearSelection,
    clearMarks,
    handleWordClick,
    releaseToolbar,
  } = useTranscriptSelection({
    containerRef,
    scrollRef,
    cutOutIds,
    freezeSelectionRef,
  });

  const {
    showFollowControl,
    followDirection,
    resumeFollowPlayhead,
    markUserScrollGesture,
  } = useTranscriptPlayheadFollow({
    scrollRef,
    containerRef,
    playing,
    activeWordId,
  });

  const {
    marks: retakeMarks,
    claimWordClick,
    panelRef: retakePanelRef,
    inset: retakeInset,
  } = useRetakeTranscriptMarks(scrollRef);
  const audioMarks = useAudioTranscriptMarks();

  // Clicking a word seeks — resume following so playback stays in view. In
  // the retake review, a click on another suggestion focuses it instead.
  const onWordClick = useCallback(
    (word: Word, el: HTMLElement) => {
      resumeFollowPlayhead();
      if (claimWordClick(word)) clearSelection();
      else handleWordClick(word, el);
    },
    [handleWordClick, resumeFollowPlayhead, claimWordClick, clearSelection]
  );

  const toolbarOpen = !!(selection && !correcting && !picker);
  const { setFloating: setToolbarFloating, floatingStyles: toolbarStyles } =
    useWordAnchorFloating({
      open: toolbarOpen,
      wordIds: selection?.ids,
      containerRef,
      placement: "top",
      offsetMain: 8,
    });

  const { setFloating: setCorrectFloating, floatingStyles: correctStyles } =
    useWordAnchorFloating({
      open: !!correcting,
      wordIds: correcting?.ids,
      containerRef,
      placement: "top",
      offsetMain: 12,
    });

  const turns = useMemo(() => groupWordsBySpeaker(words), [words]);

  const deletedCount = useMemo(() => cutOutIds.size, [cutOutIds]);
  const handleImportTranscript = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      if (!isTranscriptFile(file)) {
        alert(t("transcript.invalidFile"));
        return;
      }
      if (
        words.length > 0 &&
        !confirm(t("transcript.replaceConfirm"))
      ) {
        return;
      }
      try {
        const imported = await parseTranscriptFile(file);
        importWords(imported.words, imported.speakers);
      } catch (err) {
        console.error(err);
        alert(
          err instanceof Error
            ? localizeRuntimeMessage(err.message, t)
            : t("error.readTranscript")
        );
      }
    },
    [words.length, importWords, t]
  );

  const cutSelection = useCallback(() => {
    if (!selection) return;
    deleteWords(selection.ids);
    clearSelection();
  }, [selection, deleteWords, clearSelection]);

  const restoreSelection = useCallback(() => {
    if (!selection) return;
    restoreWords(selection.ids);
    clearSelection();
  }, [selection, restoreWords, clearSelection]);

  const openCorrect = useCallback(
    (ids: number[]) => {
      const idSet = new Set(ids);
      const text = words
        .filter((w) => idSet.has(w.id))
        .map((w) => w.text)
        .join(" ");
      freezeSelectionRef.current = true;
      setCorrectText(text);
      setCorrecting({ ids });
      releaseToolbar();
    },
    [words, releaseToolbar]
  );

  const openCorrectFromText = useCallback(
    (ids: number[], returnFocus: HTMLElement) => {
      correctReturnFocusRef.current = returnFocus;
      openCorrect(ids);
    },
    [openCorrect]
  );

  const closeCorrect = useCallback(() => {
    freezeSelectionRef.current = false;
    clearMarks();
    setCorrecting(null);
    correctReturnFocusRef.current?.focus();
    correctReturnFocusRef.current = null;
  }, [clearMarks]);

  const openPicker = useCallback(
    (kind: "speaker" | "volume") => {
      if (!selection) return;
      freezeSelectionRef.current = true;
      setPicker({ kind, ids: selection.ids });
      releaseToolbar();
    },
    [selection, releaseToolbar]
  );

  const closePicker = useCallback(() => {
    freezeSelectionRef.current = false;
    clearMarks();
    setPicker(null);
    clearSelection();
  }, [clearMarks, clearSelection]);

  const applyCorrection = useCallback(() => {
    if (!correcting) return;
    correctWords(correcting.ids, correctText);
    closeCorrect();
  }, [correcting, correctText, correctWords, closeCorrect]);

  // Close the correction popover when clicking outside of it.
  const popoverRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!correcting) return;
    const handler = (e: MouseEvent) => {
      if (!popoverRef.current?.contains(e.target as Node)) closeCorrect();
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [correcting, closeCorrect]);

  // Escape clears the transcript selection chrome. Delete / Backspace are handled
  // globally in Editor (cut words restore; kept words / clips delete).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isTypingTarget(e.target) || isInModalDialog(e.target)) return;
      if (selectedWordIds.length === 0) return;
      e.preventDefault();
      clearSelection();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [selectedWordIds, clearSelection]);

  // "@" opens the speaker picker for the current selection.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "@" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target) || isInModalDialog(e.target)) return;
      if (!selection || picker || correcting) return;
      e.preventDefault();
      openPicker("speaker");
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [selection, picker, correcting, openPicker]);

  const busy = status === "preparing" || status === "transcribing";

  return (
    // min-h-0 keeps this pane from growing to the transcript's full height —
    // without it the panel wrapper scrolls instead of the list below.
    <section className="relative flex min-h-0 min-w-0 overflow-y-hidden flex-1 flex-col bg-white dark:bg-zinc-900">
      {/* Floats above the scroller rather than sticking inside it, so the
          rubber-band overscroll only carries the transcript, not the bar. */}
      <div className="absolute inset-x-0 top-0 z-10 flex h-10 items-center gap-2 border-b border-zinc-100/80 bg-white/75 px-3 backdrop-blur-md sm:px-4 dark:border-zinc-800/80 dark:bg-zinc-900/75">
        <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
          {t("transcript.header")}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {deletedCount > 0 && (
            <span className="rounded-md bg-red-50 px-2 py-0.5 text-[9px] font-medium text-red-600 line-clamp-1 line-through dark:bg-red-950/40 dark:text-red-400">
              {t(
                deletedCount === 1
                  ? "transcript.wordDeleted"
                  : "transcript.wordsDeleted",
                { count: deletedCount }
              )}
            </span>
          )}
          <AudioMenu />
          <CaptionsMenu />
          {status === "ready" && <TranscriptToolsMenu />}
          {(status === "ready" || status === "error" || status === "transcribing") && (
            <>
              <label
                title={t("transcript.replace")}
                className="flex cursor-pointer h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-500 transition hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                <ArrowUpFromLine size={14} />
                <span className="hidden sm:inline">{t("common.import")}</span>
                <input
                  ref={importInputRef}
                  type="file"
                  accept={TRANSCRIPT_ACCEPT}
                  // Keep in the layout tree — display:none can block the OS picker.
                  className="sr-only"
                  onChange={(e) => {
                    // Take the File itself before clearing the input: in
                    // Chromium, clearing empties the FileList object in place.
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    void handleImportTranscript(file);
                  }}
                />
              </label>
            </>
          )}
          <button
            onClick={toggleShowDeleted}
            title={showDeleted ? t("transcript.hideDeleted") : t("transcript.showDeleted")}
            className="flex cursor-pointer h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-500 transition hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            {showDeleted ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
        </div>
      </div>

      {status === "ready" && <RetakeReviewPanel panelRef={retakePanelRef} />}

      {status === "ready" && words.length > 0 && (
        <TranscriptTextLayer cutOutIds={cutOutIds} onCorrect={openCorrectFromText} />
      )}

      <div
        ref={scrollRef}
        className="scrollbar-none relative min-h-0 flex-1 overflow-y-auto pt-10 scroll-pt-10"
      >
        <div
          ref={containerRef}
          className="relative mx-auto max-w-2xl px-4 py-6 sm:px-8 sm:py-8"
          // Room to scroll the last lines clear of the retake review panel.
          style={retakeInset ? { paddingBottom: retakeInset + 32 } : undefined}
        >
          {busy && (
            <div className="flex flex-col items-start gap-4">
              <div className="w-full bg-zinc-50 p-2 dark:bg-zinc-800/60">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-neutral-500 border-t-transparent dark:border-neutral-400" />
                  <p className="text-sm font-medium text-zinc-700 dark:text-zinc-200">{localizeRuntimeMessage(progress.message, t)}</p>
                  {progress.value !== null && (
                    <>
                      <div className="ml-auto w-[100px] h-1 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
                        <div
                          className="h-full rounded-full bg-neutral-500 transition-[width] duration-300 dark:bg-neutral-400"
                          style={{ width: `${progress.value * 100}%` }}
                        />
                      </div>
                      <span className="text-xs tabular-nums text-zinc-400 dark:text-zinc-500">
                        {Math.round(progress.value * 100)}%
                      </span>
                    </>
                  )}
                </div>
              </div>
              {partialText && (
                <p className="text-[15px] leading-8 text-zinc-400 dark:text-zinc-500">
                  {partialText}
                  <span className="ml-0.5 inline-block h-4 w-0.5 animate-pulse bg-neutral-500 align-middle" />
                </p>
              )}
            </div>
          )}

          {status === "error" && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-600 dark:border-red-900/30 dark:bg-red-950/30 dark:text-red-900">
              {localizeRuntimeMessage(error, t)}
            </div>
          )}

          {status === "ready" && words.length === 0 && (
              <p className="mt-2 flex items-center gap-1 text-sm font-medium text-zinc-500 dark:text-zinc-500">
                <VolumeOff size={16} /> {t("transcript.noSpeech")}
              </p>
          )}

          {status === "ready" && (
            <div className="transcript-words selection:bg-transparent">
              {turns.map((turn) => {
                const visible = showDeleted
                  ? turn.words
                  : turn.words.filter((w) => !cutOutIds.has(w.id));
                if (visible.length === 0) return null;
                // First turn in the full word list has no previous speaker to borrow from.
                const canMove = turn.words[0].id !== words[0]?.id;
                return (
                  <div key={`${turn.speaker}-${turn.words[0].id}`} className="mb-7">
                    <SpeakerLabel
                      speakerId={turn.speaker}
                      turnWordIds={turn.words.map((w) => w.id)}
                      turnStartWordId={turn.words[0].id}
                      canMove={canMove}
                    />
                    <p className="select-text text-[15px] leading-8">
                      {visible.map((w) => {
                        const split = splitBeforeWordId.get(w.id);
                        const mark = retakeMarks?.get(w.id);
                        return (
                          <React.Fragment key={w.id}>
                            {pausesBeforeWordId.get(w.id)?.map(insertionMark)}
                            {split && (
                              <SplitMarker boundaryId={split.id} onJoin={removeSceneBoundary} />
                            )}
                            <WordSpan
                              word={w}
                              cutOut={cutOutIds.has(w.id)}
                              active={w.id === activeWordId}
                              retake={mark && retakeWordClass(mark, w.id === activeWordId)}
                              underlineText={underlinesOwnText(mark)}
                              volume={audioMarks.volume.get(w.id)}
                              level={audioMarks.level.get(w.id)}
                              volumeEnd={audioMarks.runEnds.has(w.id)}
                              onClick={onWordClick}
                            />
                          </React.Fragment>
                        );
                      })}
                    </p>
                  </div>
                );
              })}
              {pausesBeforeWordId.has(END_OF_TRANSCRIPT) && (
                <p className="text-[15px] leading-8">{pausesBeforeWordId.get(END_OF_TRANSCRIPT)!.map(insertionMark)}</p>
              )}
            </div>
          )}

          {toolbarOpen && selection && (
            <FloatingPortal>
              <div
                ref={setToolbarFloating}
                data-transcript-toolbar
                className="z-40 flex items-center gap-0.5 rounded-xl border border-zinc-200 bg-white p-1 shadow-lg shadow-zinc-900/10 dark:border-zinc-700 dark:bg-zinc-800 dark:shadow-black/30"
                style={toolbarStyles}
                onMouseDown={(e) => e.preventDefault()}
              >
                {selection.anyKept && (
                  <button
                    onClick={cutSelection}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-red-50 hover:text-red-600 dark:text-zinc-200 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                  >
                    <Scissors size={13} />
                    {t("transcript.cut")}
                  </button>
                )}
                {selection.anyDeleted && (
                  <button
                    onClick={restoreSelection}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-emerald-50 hover:text-emerald-600 dark:text-zinc-200 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-400"
                  >
                    <RotateCcw size={13} />
                    {t("common.restore")}
                  </button>
                )}
                <button
                  onClick={() => openCorrect(selection.ids)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-700"
                >
                  <Pencil size={13} />
                  {t("transcript.correct")}
                </button>
                <SelectionSpeakerButton onClick={() => openPicker("speaker")} />
                {selection.anyKept && (
                  <SelectionVolumeButton wordIds={selection.ids} onClick={() => openPicker("volume")} />
                )}
              </div>
            </FloatingPortal>
          )}

          {picker?.kind === "speaker" && (
            <SelectionSpeakerPopover wordIds={picker.ids} containerRef={containerRef} onClose={closePicker} />
          )}
          {picker?.kind === "volume" && (
            <SelectionVolumePopover wordIds={picker.ids} containerRef={containerRef} onClose={closePicker} />
          )}

          {correcting && (
            <FloatingPortal>
              <div
                ref={(node: HTMLDivElement | null) => {
                  popoverRef.current = node;
                  setCorrectFloating(node);
                }}
                className="z-40 w-80 max-w-[calc(100vw-16px)] rounded-2xl border border-zinc-200 bg-white p-3 shadow-xl shadow-zinc-900/10 dark:border-zinc-700 dark:bg-zinc-800 dark:shadow-black/40"
                style={correctStyles}
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{t("transcript.correct")}</span>
                  <button
                    onClick={closeCorrect}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
                  >
                    <X size={13} />
                  </button>
                </div>
                <input
                  autoFocus
                  value={correctText}
                  onChange={(e) => setCorrectText(e.target.value)}
                  onFocus={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applyCorrection();
                    else if (e.key === "Escape") closeCorrect();
                  }}
                  className="w-full rounded-lg border border-zinc-300 bg-zinc-50 px-2.5 py-1.5 text-sm text-zinc-800 outline-none focus:border-zinc-500 focus:bg-white dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:border-zinc-400 dark:focus:bg-zinc-950"
                />
                <div className="mt-2.5 flex justify-end">
                  <button
                    onClick={applyCorrection}
                    disabled={correctText.trim().length === 0}
                    className="cursor-pointer flex h-8 items-center rounded-full bg-zinc-900 px-4 text-[13px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                  >
                    {t("transcript.correct")}
                  </button>
                </div>
              </div>
            </FloatingPortal>
          )}
        </div>
      </div>
      {/* Gradient overlay — must match the transcript panel surface */}
      <div className="absolute z-10 pointer-events-none inset-x-0 bottom-0 w-full h-20 bg-gradient-to-t from-white to-transparent dark:from-zinc-900" />
      {showFollowControl && (
        <button
          type="button"
          onClick={resumeFollowPlayhead}
          title={t("transcript.scrollWithPlayhead")}
          style={retakeInset ? { bottom: retakeInset + 12 } : undefined}
          className="absolute bottom-5 left-1/2 z-20 flex -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border border-zinc-200 bg-white/95 px-3 py-1.5 text-xs font-medium text-zinc-700 backdrop-blur-sm transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800/95 dark:text-zinc-200 dark:hover:bg-zinc-700"
        >
          {followDirection === "up" && <ArrowUp size={13} />}
          {followDirection === "down" && <ArrowDown size={13} />}
          {followDirection === null && <ChevronLast size={13} />}
          {t("transcript.follow")}
        </button>
      )}
      <TranscriptScrollIndicator
        scrollRef={scrollRef}
        contentRef={containerRef}
        onUserScroll={markUserScrollGesture}
      />
    </section>
  );
}
