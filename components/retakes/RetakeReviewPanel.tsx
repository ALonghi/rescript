"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Eye, SearchCheck, Undo2 } from "lucide-react";
import { selectRetakeSuggestions, useEditorStore } from "@/lib/store";
import { findRemovedRetakes, type RetakeSuggestion } from "@/lib/retakes";
import { knock } from "@/hooks/usePlaybackRateNudge";
import { useRetakeReviewKeys } from "@/hooks/useRetakeReviewKeys";
import { useRetakeReviewSync } from "@/hooks/useRetakeReviewSync";
import { useI18n } from "../I18nProvider";
import { focusRetake, toggleRetakePreview } from "./reviewCommands";
import { buildRetakePreview, previewRoleText, RETAKE_KIND_LABEL } from "./reviewModel";
import RetakeSuggestionView, { type PanelDensity } from "./RetakeSuggestionView";
import { CloseButton, ReviewButton } from "./reviewControls";

/** Below these transcript-pane heights the panel drops its reason line / all but its actions. */
const COMPACT_PANE_PX = 280;
const TINY_PANE_PX = 120;

/** Announced text for a long cut or take is cut short; the panel shows the rest. */
const SPOKEN_WORDS = 12;

/** Words for an announcement: shortened, and without closing punctuation the message adds. */
function spoken(text: string): string {
  const words = text.split(/\s+/);
  if (words.length > SPOKEN_WORDS) return `${words.slice(0, SPOKEN_WORDS).join(" ")} …`;
  return text.replace(/[.,;:!?。，、；：！？]+$/u, "");
}

/**
 * Once an action has moved the focus on, bring the playhead along, as J / K
 * do, so Space plays the suggestion now in view.
 */
function followFocus(): void {
  const next = useEditorStore.getState().retakeReview.activeId;
  if (next) focusRetake(next, { seek: true });
}

/**
 * The retake review: a panel docked over the bottom of the transcript that
 * walks through the suggestions one at a time (cut, skip, listen before and
 * after, move on), then says when everything is reviewed. Docked rather than
 * anchored to the words, so its buttons stay put from one suggestion to the
 * next and it never covers the words being judged.
 *
 * The status region stays mounted while the review is closed, so screen
 * readers already know it when the first announcement arrives.
 */
export default function RetakeReviewPanel({
  panelRef,
}: {
  /** Receives the panel element, for the transcript to measure. */
  panelRef?: (el: HTMLElement | null) => void | (() => void);
}) {
  const open = useEditorStore((s) => s.retakeReview.open);
  const [announcement, setAnnouncement] = useState("");
  // A repeat of the same text gets a trailing space so it is read again.
  const announce = useCallback((message: string) => {
    setAnnouncement((prev) => (prev === message ? `${message} ` : message));
  }, []);
  // Nothing stale left to find in browse mode once the review is closed.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) setAnnouncement("");
  }

  return (
    <>
      <div role="status" className="sr-only">
        {announcement}
      </div>
      {open && <ReviewDialog panelRef={panelRef} announce={announce} />}
    </>
  );
}

function ReviewDialog({
  panelRef,
  announce,
}: {
  panelRef?: (el: HTMLElement | null) => void | (() => void);
  announce: (message: string) => void;
}) {
  const { t } = useI18n();
  const suggestions = useEditorStore(selectRetakeSuggestions);
  const activeId = useEditorStore((s) => s.retakeReview.activeId);
  const dismissedCount = useEditorStore((s) => s.dismissedRetakeIds.length);
  useRetakeReviewSync(true);

  const activeIndex = suggestions.findIndex((r) => r.id === activeId);
  // The sync hook keeps the focus valid; this only covers the moment between.
  const index = activeIndex >= 0 ? activeIndex : suggestions.length > 0 ? 0 : -1;
  const shown: RetakeSuggestion | null = index >= 0 ? suggestions[index] : null;

  // "Done" once there was something to review; "empty" if there never was.
  const [hadSuggestions, setHadSuggestions] = useState(suggestions.length > 0);
  if (suggestions.length > 0 && !hadSuggestions) setHadSuggestions(true);
  const mode = shown ? "review" : hadSuggestions || dismissedCount > 0 ? "done" : "empty";

  const titleId = useId();
  const hintId = useId();
  const rootRef = useRef<HTMLElement | null>(null);
  const counterRef = useRef<HTMLSpanElement | null>(null);
  const setRoot = useCallback(
    (el: HTMLElement | null) => {
      rootRef.current = el;
      return panelRef?.(el);
    },
    [panelRef]
  );

  // How much the panel may show, from the height of the transcript pane it
  // floats in: a short desktop window or a dragged divider can leave ~60px.
  const [paneHeight, setPaneHeight] = useState(Infinity);
  useLayoutEffect(() => {
    const pane = rootRef.current?.parentElement;
    if (!pane) return;
    const measure = () => setPaneHeight(pane.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const density: PanelDensity =
    paneHeight < TINY_PANE_PX ? "tiny" : paneHeight < COMPACT_PANE_PX ? "compact" : "full";

  // Opening moves focus in, so the keys and the screen reader land here (the
  // Tools menu item that opened it is about to be hidden anyway).
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);
  // A view swap can remove the focused button; keep focus in the panel then.
  useEffect(() => {
    const active = document.activeElement;
    if (active === document.body || active === null || !document.contains(active)) {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [mode]);

  const describe = useCallback(
    (s: RetakeSuggestion, position: number, total: number) => {
      const preview = buildRetakePreview(useEditorStore.getState().words, s);
      return t("retakes.announceActive", {
        position,
        total,
        kind: t(RETAKE_KIND_LABEL[s.kind]),
        cut: spoken(previewRoleText(preview, "cut")),
        keep: spoken(previewRoleText(preview, "keep")),
      });
    },
    [t]
  );

  // Announce whichever suggestion is focused, unless an action just did.
  const announcedRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const id = shown?.id ?? null;
    if (announcedRef.current === id) return;
    const opening = announcedRef.current === undefined;
    announcedRef.current = id;
    if (shown) {
      const text = describe(shown, index + 1, suggestions.length);
      announce(
        opening ? `${t("retakes.announceOpen", { count: suggestions.length })} ${text}` : text
      );
    } else if (opening) {
      announce(t(mode === "empty" ? "retakes.emptyTitle" : "retakes.announceDone"));
    }
  }, [shown, index, suggestions.length, mode, describe, announce, t]);

  /** Say what an action did, then where the review moved to. */
  const announceAfter = useCallback(
    (what: string) => {
      const st = useEditorStore.getState();
      const visible = selectRetakeSuggestions(st);
      const i = visible.findIndex((r) => r.id === st.retakeReview.activeId);
      announcedRef.current = i >= 0 ? visible[i].id : null;
      announce(
        i >= 0
          ? `${what} ${describe(visible[i], i + 1, visible.length)}`
          : `${what} ${t("retakes.announceDone")}`
      );
    },
    [announce, describe, t]
  );

  const step = useCallback(
    (delta: -1 | 1) => {
      if (index < 0) return;
      const target = suggestions[index + delta];
      if (target) focusRetake(target.id, { seek: true });
      else knock(counterRef.current, delta);
    },
    [index, suggestions]
  );

  const cut = useCallback(() => {
    if (!shown) return;
    const text = spoken(
      previewRoleText(buildRetakePreview(useEditorStore.getState().words, shown), "cut")
    );
    useEditorStore.getState().acceptRetake(shown.id);
    followFocus();
    announceAfter(t("retakes.announceCut", { text }));
  }, [shown, announceAfter, t]);

  const skip = useCallback(() => {
    if (!shown) return;
    useEditorStore.getState().dismissRetake(shown.id);
    followFocus();
    announceAfter(t("retakes.announceSkipped"));
  }, [shown, announceAfter, t]);

  const cutAll = useCallback(() => {
    const count = selectRetakeSuggestions(useEditorStore.getState()).length;
    if (count === 0) return;
    useEditorStore.getState().acceptAllRetakes();
    announceAfter(t("retakes.announceCutAll", { count }));
  }, [announceAfter, t]);

  const showSkipped = useCallback(() => {
    useEditorStore.getState().undismissRetakes();
    followFocus();
    announceAfter(t("retakes.announceShown"));
  }, [announceAfter, t]);

  const close = useCallback(() => {
    const root = rootRef.current;
    const active = document.activeElement;
    const hadFocus = !!root && (root.contains(active) || active === document.body);
    useEditorStore.getState().closeRetakeReview();
    if (!hadFocus) return;
    // Back to where the review was opened from (or into the transcript).
    const back =
      document.querySelector<HTMLElement>("[data-transcript-tools-trigger]") ??
      document.querySelector<HTMLElement>("[data-transcript-text]");
    back?.focus({ preventScroll: true });
  }, []);

  useRetakeReviewKeys(true, {
    next: () => step(1),
    prev: () => step(-1),
    cut,
    skip,
    "play-original": () => shown && toggleRetakePreview(shown.id, "original"),
    "play-result": () => shown && toggleRetakePreview(shown.id, "result"),
    close,
  });

  return (
    <section
      ref={setRoot}
      role="dialog"
      aria-labelledby={titleId}
      aria-describedby={hintId}
      data-retake-review
      data-density={density}
      tabIndex={-1}
      // As wide as the transcript column, so no clipped lines peek out at its
      // sides. Rises from the edge it docks to; reduced motion keeps the fade.
      // Never taller than the transcript pane (a short desktop window stacks
      // the panes and leaves it ~60px): it scrolls, with its actions pinned.
      className="absolute inset-x-2 bottom-2 z-30 mx-auto max-h-[calc(100%-1rem)] max-w-2xl overflow-y-auto overscroll-contain rounded-2xl sm:max-h-[calc(100%-2rem)] border border-zinc-200 bg-white/95 p-3 shadow-xl shadow-zinc-900/10 outline-none backdrop-blur-md transition-[opacity,translate] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] starting:opacity-0 motion-safe:starting:translate-y-2 sm:inset-x-4 sm:bottom-4 sm:p-3.5 data-[density=tiny]:inset-x-1 data-[density=tiny]:bottom-1 data-[density=tiny]:max-h-[calc(100%-0.5rem)] data-[density=tiny]:rounded-xl data-[density=tiny]:p-1.5 dark:border-zinc-700 dark:bg-zinc-800/95 dark:shadow-black/40"
    >
      <h2 id={titleId} className="sr-only">
        {t("retakes.title")}
      </h2>
      <p id={hintId} hidden>
        {t("retakes.keysHint")}
      </p>
      {mode === "review" && shown ? (
        <RetakeSuggestionView
          density={density}
          suggestion={shown}
          position={index + 1}
          total={suggestions.length}
          dismissedCount={dismissedCount}
          counterRef={counterRef}
          onStep={step}
          onCut={cut}
          onSkip={skip}
          onCutAll={cutAll}
          onShowSkipped={showSkipped}
          onClose={close}
        />
      ) : (
        <ClosingView
          mode={mode === "empty" ? "empty" : "done"}
          dismissedCount={dismissedCount}
          onShowSkipped={showSkipped}
          onClose={close}
        />
      )}
    </section>
  );
}

/** "All reviewed" (with undo and the skipped ones one click away), or "none found". */
function ClosingView({
  mode,
  dismissedCount,
  onShowSkipped,
  onClose,
}: {
  mode: "done" | "empty";
  dismissedCount: number;
  onShowSkipped: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const canUndo = useEditorStore((s) => s.past.length > 0);
  const undo = useEditorStore((s) => s.undo);

  if (mode === "empty") {
    return (
      <ClosingHeader
        icon={<SearchCheck size={15} aria-hidden />}
        tone="neutral"
        title={t("retakes.emptyTitle")}
        body={t("retakes.emptyBody")}
        onClose={onClose}
      />
    );
  }

  // Counted from the transcript, so undo and redo keep it honest.
  const cutCount = findRemovedRetakes(words).length;
  const summary =
    [
      cutCount > 0 ? t("retakes.cutCount", { count: cutCount }) : null,
      dismissedCount > 0 ? t("retakes.skippedCount", { count: dismissedCount }) : null,
    ]
      .filter(Boolean)
      .join(" · ") || t("retakes.doneNothingLeft");

  return (
    <>
      <ClosingHeader
        icon={<Check size={15} strokeWidth={2.5} aria-hidden />}
        tone="success"
        title={t("retakes.doneTitle")}
        body={summary}
        onClose={onClose}
      />
      <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
        {dismissedCount > 0 && (
          <ReviewButton variant="secondary" onClick={onShowSkipped}>
            <Eye size={13} aria-hidden />
            {t("retakes.showSkippedCount", { count: dismissedCount })}
          </ReviewButton>
        )}
        {canUndo && (
          <ReviewButton variant="secondary" onClick={undo} title={t("editor.undo")}>
            <Undo2 size={13} aria-hidden />
            {t("retakes.undo")}
          </ReviewButton>
        )}
        <ReviewButton variant="primary" onClick={onClose}>
          {t("retakes.done")}
        </ReviewButton>
      </div>
    </>
  );
}

function ClosingHeader({
  icon,
  tone,
  title,
  body,
  onClose,
}: {
  icon: ReactNode;
  tone: "success" | "neutral";
  title: string;
  body: string;
  onClose: () => void;
}) {
  return (
    <div className="flex items-start gap-3">
      <span
        className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full ${
          tone === "success"
            ? "bg-emerald-50 text-emerald-600 dark:bg-emerald-400/10 dark:text-emerald-400"
            : "bg-zinc-100 text-zinc-500 dark:bg-zinc-700/60 dark:text-zinc-400"
        }`}
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <h3 className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">{title}</h3>
        <p className="mt-0.5 text-[12.5px] leading-snug text-zinc-500 dark:text-zinc-400">
          {body}
        </p>
      </div>
      <CloseButton onClick={onClose} />
    </div>
  );
}
