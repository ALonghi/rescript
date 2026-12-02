/**
 * The decisions behind the retake review UI, as plain functions: which
 * transcript words get marked and how, the short before/after preview, how a
 * reason reads, how sure a suggestion is, where focus goes when the focused
 * suggestion disappears, and which key does what. No React and no store, so
 * tests import it directly.
 */
import type { MessageKey } from "@/lib/i18n";
import type { RetakeKind, RetakeReason, RetakeSuggestion } from "@/lib/retakes";
import type { EditSnapshot, Word } from "@/lib/types";

// ---------------------------------------------------------------------------
// Transcript marks
// ---------------------------------------------------------------------------

export type RetakeWordRole = "cut" | "keep";
/** Where a word sits in its highlighted run, for rounded ends. */
export type RetakeWordEdge = "start" | "end" | "both";

export type RetakeWordMark = {
  /** The suggestion the word belongs to. */
  id: string;
  role: RetakeWordRole;
  /** Part of the focused suggestion. */
  active: boolean;
  /** First / last word of its run; null in the middle of one. */
  edge: RetakeWordEdge | null;
};

function edgeOf(i: number, n: number): RetakeWordEdge | null {
  if (n === 1) return "both";
  if (i === 0) return "start";
  if (i === n - 1) return "end";
  return null;
}

/**
 * Marks for the words the open review highlights: the cut words of every
 * suggestion, plus the kept take of the focused one. Other kept takes stay
 * plain, or every repeated phrase in the transcript would light up twice.
 * A word that one suggestion cuts and another keeps (a stutter inside a
 * retake's last take) shows as cut: that is what accepting it would do.
 */
export function buildRetakeMarks(
  suggestions: readonly RetakeSuggestion[],
  activeId: string | null
): Map<number, RetakeWordMark> {
  const marks = new Map<number, RetakeWordMark>();
  let active: RetakeSuggestion | null = null;
  for (const s of suggestions) {
    const isActive = s.id === activeId;
    if (isActive) active = s;
    const n = s.cutWordIds.length;
    s.cutWordIds.forEach((wordId, i) => {
      marks.set(wordId, { id: s.id, role: "cut", active: isActive, edge: edgeOf(i, n) });
    });
  }
  if (active) {
    const { id, keepWordIds } = active;
    keepWordIds.forEach((wordId, i) => {
      if (marks.has(wordId)) return;
      marks.set(wordId, { id, role: "keep", active: true, edge: edgeOf(i, keepWordIds.length) });
    });
  }
  return marks;
}

// ---------------------------------------------------------------------------
// Before / after preview
// ---------------------------------------------------------------------------

export type RetakePreviewRole = "context" | "cut" | "keep";

/** One run of same-role words; `null` stands for words elided as "…". */
export type RetakePreviewRun = { role: RetakePreviewRole; words: Array<Word | null> };

export type RetakePreviewText = {
  runs: RetakePreviewRun[];
  /** More of the speaker's turn comes before / after what is shown. */
  leading: boolean;
  trailing: boolean;
};

export const RETAKE_PREVIEW_LIMITS = {
  /** Words of context on each side. */
  context: 3,
  /** Longer cuts show their start and end around an ellipsis. */
  maxCut: 12,
  /** Longer kept takes show their start, then an ellipsis. */
  maxKeep: 12,
};

const indexCache = new WeakMap<readonly Word[], Map<number, number>>();

/** Word id → index, built once per words array (the store replaces it on every edit). */
export function wordIndexById(words: readonly Word[]): Map<number, number> {
  let index = indexCache.get(words);
  if (!index) {
    index = new Map();
    for (let i = 0; i < words.length; i++) index.set(words[i].id, i);
    indexCache.set(words, index);
  }
  return index;
}

const SENTENCE_END = /[.!?。！？]["'”’»)\]]*$/u;

/**
 * Up to `limit` kept words next to `from`, walking by `step`, within the same
 * speaker's sentence. `more` says the limit cut it short (worth an ellipsis);
 * reaching the sentence's edge or the turn's isn't.
 */
function contextWords(
  words: readonly Word[],
  from: number,
  step: 1 | -1,
  limit: number
): { words: Word[]; more: boolean } {
  const out: Word[] = [];
  const speaker = words[from].speaker;
  let more = false;
  // A take that ends its sentence has no "after" in it.
  if (step === 1 && SENTENCE_END.test(words[from].text.trim())) return { words: out, more };
  for (let i = from + step; i >= 0 && i < words.length; i += step) {
    const w = words[i];
    if (w.deleted) continue;
    if (w.speaker !== speaker) break;
    // Walking back, a sentence end belongs to the sentence before.
    if (step === -1 && SENTENCE_END.test(w.text.trim())) break;
    if (out.length === limit) {
      more = true;
      break;
    }
    out.push(w);
    if (step === 1 && SENTENCE_END.test(w.text.trim())) break;
  }
  if (step === -1) out.reverse();
  return { words: out, more };
}

function elideMiddle(words: Word[], max: number): Array<Word | null> {
  if (words.length <= max) return words;
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return [...words.slice(0, head), null, ...words.slice(words.length - tail)];
}

/**
 * The text a suggestion is judged by: a little context, the words it would cut,
 * then the take it keeps, then a little more context. Long runs are elided.
 */
export function buildRetakePreview(
  words: readonly Word[],
  suggestion: RetakeSuggestion,
  limits = RETAKE_PREVIEW_LIMITS
): RetakePreviewText {
  const index = wordIndexById(words);
  const pick = (ids: number[]) =>
    ids.flatMap((id) => {
      const i = index.get(id);
      return i === undefined ? [] : [words[i]];
    });
  const cut = pick(suggestion.cutWordIds);
  const keep = pick(suggestion.keepWordIds);
  if (cut.length === 0) return { runs: [], leading: false, trailing: false };

  const runs: RetakePreviewRun[] = [];
  const before = contextWords(words, index.get(cut[0].id)!, -1, limits.context);
  if (before.words.length > 0) runs.push({ role: "context", words: before.words });
  runs.push({ role: "cut", words: elideMiddle(cut, limits.maxCut) });

  let trailing = false;
  if (keep.length > limits.maxKeep) {
    runs.push({ role: "keep", words: [...keep.slice(0, limits.maxKeep - 1), null] });
  } else if (keep.length > 0) {
    runs.push({ role: "keep", words: keep });
    const after = contextWords(words, index.get(keep[keep.length - 1].id)!, 1, limits.context);
    if (after.words.length > 0) runs.push({ role: "context", words: after.words });
    trailing = after.more;
  }
  return { runs, leading: before.more, trailing };
}

/** The words of one role as plain text ("…" where elided), for announcements. */
export function previewRoleText(preview: RetakePreviewText, role: RetakePreviewRole): string {
  return preview.runs
    .filter((run) => run.role === role)
    .flatMap((run) => run.words.map((w) => (w ? w.text : "…")))
    .join(" ");
}

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------

export type LocalizedMessage = { key: MessageKey; params: Record<string, string | number> };

export const RETAKE_KIND_LABEL: Record<RetakeKind, MessageKey> = {
  stutter: "retakes.kindStutter",
  repeat: "retakes.kindRepeat",
  restart: "retakes.kindRestart",
  retake: "retakes.kindRetake",
};

/** Why the suggestion was made, as a catalog message. */
export function retakeReasonMessage(reason: RetakeReason): LocalizedMessage {
  switch (reason.code) {
    case "partial-word":
      return { key: "retakes.reasonPartialWord", params: { text: reason.text, phrase: reason.phrase } };
    case "repeated-word":
    case "repeated-phrase":
      return reason.count === 2
        ? { key: "retakes.reasonRepeatedTwice", params: { phrase: reason.phrase } }
        : { key: "retakes.reasonRepeated", params: { phrase: reason.phrase, count: reason.count } };
    case "restart":
      return { key: "retakes.reasonRestart", params: { phrase: reason.phrase } };
    case "retake":
      return reason.count === 2
        ? { key: "retakes.reasonRetakeTwice", params: {} }
        : { key: "retakes.reasonRetake", params: { count: reason.count } };
  }
}

export type RetakeConfidence = "high" | "medium" | "low";

/** Coarse confidence bands: "low" ones deserve a listen before cutting. */
export function retakeConfidence(confidence: number): RetakeConfidence {
  if (confidence >= 0.8) return "high";
  if (confidence >= 0.6) return "medium";
  return "low";
}

export const RETAKE_CONFIDENCE_LABEL: Record<RetakeConfidence, MessageKey> = {
  high: "retakes.confidenceHigh",
  medium: "retakes.confidenceMedium",
  low: "retakes.confidenceLow",
};

// ---------------------------------------------------------------------------
// Focus
// ---------------------------------------------------------------------------

/** The first suggestion at or after `time`, else the last one; null when none. */
export function retakeAtOrAfter(
  suggestions: readonly RetakeSuggestion[],
  time: number
): RetakeSuggestion | null {
  return (
    suggestions.find((r) => r.cutStart >= time - 1e-6) ??
    suggestions[suggestions.length - 1] ??
    null
  );
}

/** The first suggestion in `after` that `before` didn't have: what came back. */
export function returnedRetake(
  before: readonly RetakeSuggestion[],
  after: readonly RetakeSuggestion[]
): RetakeSuggestion | null {
  const known = new Set(before.map((r) => r.id));
  return after.find((r) => !known.has(r.id)) ?? null;
}

type HistoryState = {
  words: readonly Word[];
  past: readonly EditSnapshot[];
  future: readonly EditSnapshot[];
};

/**
 * Whether `next` is `prev` after an undo or a redo, as opposed to a fresh
 * edit (which also pushes `prev.words` onto the past, but empties the future).
 */
export function historyStep(prev: HistoryState, next: HistoryState): "undo" | "redo" | null {
  if (next.words === prev.words) return null;
  const restored = prev.past[prev.past.length - 1];
  if (restored?.words === next.words && next.future[0]?.words === prev.words) return "undo";
  if (prev.future[0]?.words === next.words) return "redo";
  return null;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export type RetakeKeyAction =
  | "next"
  | "prev"
  | "cut"
  | "skip"
  | "play-original"
  | "play-result"
  | "close";

/** What a key press landed on, as far as the review is concerned. */
export type RetakeKeyTarget =
  /** A text field: keys are typing. */
  | "typing"
  /**
   * Inside a widget that owns its keys: another popup (menu, dialog,
   * listbox) or a control driven by arrows (slider, panel separator).
   */
  | "popup"
  /** A button or link: Enter activates it natively. */
  | "control"
  /** The review panel itself. */
  | "review"
  /** Anywhere else (the page, the transcript). */
  | "other";

export type RetakeKeyContext = {
  target: RetakeKeyTarget;
  /** Transcript words are selected (Escape clears them first). */
  hasSelection: boolean;
  /** A menu or dialog is open somewhere (Escape closes that first). */
  popupOpen: boolean;
};

type KeyLike = {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  repeat?: boolean;
};

/**
 * The review's shortcuts. Space stays play / pause, S stays split and ⌘Z
 * stays undo (the editor owns those); held keys only repeat navigation, so
 * holding A can't cut every suggestion in a second.
 */
export function retakeKeyAction(e: KeyLike, ctx: RetakeKeyContext): RetakeKeyAction | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (ctx.target === "typing" || ctx.target === "popup") return null;
  // Caps Lock shouldn't matter; a held Shift only means something for P.
  const letter = e.key.length === 1 ? e.key.toLowerCase() : null;
  if (letter && e.shiftKey && letter !== "p") return null;

  let action: RetakeKeyAction | null = null;
  if (letter === "j" || e.key === "ArrowRight") action = "next";
  else if (letter === "k" || e.key === "ArrowLeft") action = "prev";
  else if (letter === "a") action = "cut";
  else if (letter === "d") action = "skip";
  else if (letter === "p") action = e.shiftKey ? "play-result" : "play-original";
  else if (e.key === "Enter" && !e.shiftKey) {
    // A focused button keeps Enter for itself.
    action = ctx.target === "control" ? null : "cut";
  } else if (e.key === "Delete" || e.key === "Backspace") {
    // Same meaning as everywhere in the editor: cut what's highlighted. With
    // words selected outside the panel, the editor cuts those instead.
    action = ctx.hasSelection && ctx.target !== "review" ? null : "cut";
  } else if (e.key === "Escape") {
    action = ctx.hasSelection || ctx.popupOpen ? null : "close";
  }
  if (action && e.repeat && action !== "next" && action !== "prev") return null;
  return action;
}
