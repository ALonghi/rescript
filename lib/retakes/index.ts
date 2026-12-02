/**
 * Find stutters, repeated words and phrases, and restarted sentences
 * ("retakes") in a transcript, and suggest which words to cut.
 *
 * Heuristics only, no model: everything works on normalized word tokens and
 * their timings. Three detectors run over the not-yet-deleted words:
 *
 * 1. **Repeats** — the same word or short phrase said again right away
 *    ("I I think", "the the", "so we, so we decided", "th- the"). The last copy
 *    is kept; the earlier copies are cut.
 * 2. **Restarts** — a clause abandoned mid-way and started over inside one
 *    sentence ("so the main thing, so the main reason is"). The fresh start is
 *    kept; the abandoned attempt is cut.
 * 3. **Retakes** — consecutive sentence-like segments where a later one
 *    substantially repeats an earlier one ("Today we're going to. Today we're
 *    going to talk about pricing."). The **last** take is kept; every earlier
 *    attempt, and anything said between the attempts, is cut.
 *
 * Fillers ("um", "uh") and `...` disfluency placeholders are ignored when
 * matching, but fillers that sit inside a cut are cut along with it. Deleted
 * words are skipped entirely, so accepting a suggestion makes it disappear and
 * undoing brings it back.
 *
 * Guards against false positives: intentional repetition ("very very",
 * "no no no", "bye bye", "谢谢"), grammatical doubles ("that that", "die die",
 * "nous nous"), numbers, repeats across speakers, lists and parallel sentences
 * ("I like cats, I like dogs and I like birds").
 *
 * Chinese has no spaces, so its words are whatever the transcriber produced.
 * Repeats and restarts are matched on those tokens; retakes compare segments
 * character by character, so they work however the text was split.
 */
import { isDisfluencyPlaceholder } from "../disfluencies";
import { isFillerWord } from "../fillers";
import type { Word } from "../types";
import { findRepeats, findRestarts, findRetakes, type Candidate } from "./detectors";
import { segmentTokens, tokenize, type Token } from "./tokens";
import {
  DEFAULT_RETAKE_SETTINGS,
  type RetakeSettings,
  type RetakeSuggestion,
} from "./types";

export { normalizeToken } from "./tokens";
export {
  DEFAULT_RETAKE_SETTINGS,
  type RetakeKind,
  type RetakeReason,
  type RetakeSettings,
  type RetakeSuggestion,
} from "./types";

function toSuggestion(words: Word[], tokens: Token[], c: Candidate): RetakeSuggestion | null {
  const firstIndex = tokens[c.cutFrom].index;
  const keepIndex = tokens[c.keepFrom].index;
  const keepLastIndex = tokens[c.keepTo - 1].index;
  const cut: Word[] = [];
  for (let i = firstIndex; i < keepIndex; i++) if (!words[i].deleted) cut.push(words[i]);
  if (cut.length === 0) return null;
  const keep: Word[] = [];
  for (let i = keepIndex; i <= keepLastIndex; i++) if (!words[i].deleted) keep.push(words[i]);
  return {
    id: `${c.kind}:${cut[0].id}-${cut[cut.length - 1].id}`,
    kind: c.kind,
    confidence: Math.round(c.confidence * 100) / 100,
    cutWordIds: cut.map((w) => w.id),
    keepWordIds: keep.map((w) => w.id),
    cutStart: cut[0].start,
    cutEnd: Math.max(...cut.map((w) => w.end)),
    keepStart: keep[0].start,
    keepEnd: Math.max(...keep.map((w) => w.end)),
    reason: c.reason,
  };
}

/**
 * Detect retakes, restarts, repeats and stutters among the not-deleted words.
 * Words must be in transcript order (as the store keeps them). Suggestions
 * never overlap and come back in transcript order.
 */
export function detectRetakes(
  words: Word[],
  settings: Partial<RetakeSettings> = {}
): RetakeSuggestion[] {
  const s: RetakeSettings = { ...DEFAULT_RETAKE_SETTINGS, ...settings };
  const tokens = tokenize(words);
  if (tokens.length < 2) return [];
  const segments = segmentTokens(tokens, s);

  const candidates = [
    ...findRetakes(words, tokens, segments, s),
    ...findRestarts(words, tokens, segments, s),
    ...findRepeats(words, tokens, s),
  ].filter((c) => c.confidence >= s.minConfidence - 1e-9);

  // Larger structures first; a stutter inside a cut retake is moot.
  candidates.sort(
    (a, b) => a.priority - b.priority || b.confidence - a.confidence || a.cutFrom - b.cutFrom
  );
  const taken = new Set<number>();
  const chosen: RetakeSuggestion[] = [];
  for (const c of candidates) {
    const suggestion = toSuggestion(words, tokens, c);
    if (!suggestion) continue;
    if (suggestion.cutWordIds.some((id) => taken.has(id))) continue;
    for (const id of suggestion.cutWordIds) taken.add(id);
    chosen.push(suggestion);
  }
  return chosen.sort((a, b) => a.cutStart - b.cutStart || a.cutEnd - b.cutEnd);
}

const detectCache = new WeakMap<Word[], RetakeSuggestion[]>();

/**
 * {@link detectRetakes} with default settings, memoized per words array. The
 * store replaces the array on every edit, so this recomputes exactly when the
 * transcript changes and every component can call it freely.
 */
export function getRetakeSuggestions(words: Word[]): RetakeSuggestion[] {
  let cached = detectCache.get(words);
  if (!cached) {
    cached = detectRetakes(words);
    detectCache.set(words, cached);
  }
  return cached;
}

const removedCache = new WeakMap<Word[], RetakeSuggestion[]>();

/**
 * Retakes that have already been cut: what "Restore retakes" brings back.
 * Detection runs on the transcript as if nothing were deleted, then keeps the
 * suggestions whose cut words are all deleted while their kept take is still
 * there (so a region cut wholesale doesn't count).
 */
export function findRemovedRetakes(words: Word[]): RetakeSuggestion[] {
  let cached = removedCache.get(words);
  if (cached) return cached;
  const deleted = new Set(words.filter((w) => w.deleted).map((w) => w.id));
  if (deleted.size === 0) {
    cached = [];
  } else {
    const original = words.map((w) => (w.deleted ? { ...w, deleted: false } : w));
    // Fillers inside a cut retake may have been restored on their own since.
    const fillers = new Set(
      words
        .filter((w) => isFillerWord(w.text) || isDisfluencyPlaceholder(w.text))
        .map((w) => w.id)
    );
    cached = detectRetakes(original).filter(
      (sug) =>
        sug.cutWordIds.some((id) => deleted.has(id)) &&
        sug.cutWordIds.every((id) => deleted.has(id) || fillers.has(id)) &&
        sug.keepWordIds.some((id) => !deleted.has(id))
    );
  }
  removedCache.set(words, cached);
  return cached;
}

/** Word ids "Restore retakes" brings back (deleted words only). */
export function findRemovedRetakeWordIds(words: Word[]): number[] {
  const deleted = new Set(words.filter((w) => w.deleted).map((w) => w.id));
  const ids = new Set<number>();
  for (const sug of findRemovedRetakes(words)) {
    for (const id of sug.cutWordIds) if (deleted.has(id)) ids.add(id);
  }
  return words.filter((w) => ids.has(w.id)).map((w) => w.id);
}
