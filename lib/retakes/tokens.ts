/**
 * Turning words into matchable tokens and sentence-like segments, plus the
 * sequence comparisons the retake detectors share.
 */
import { isDisfluencyPlaceholder } from "../disfluencies";
import { isFillerWord } from "../fillers";
import type { Word } from "../types";
import type { RetakeSettings } from "./types";
import { NUMBER_WORDS } from "./wordLists";

export const HAN = /\p{Script=Han}/u;
const SENTENCE_END = /[.!?。！？]["'”’»)\]]*$/u;
const ELLIPSIS = /(\.\.\.|…)["'”’»)\]]*$/u;
const DASH_END = /[\p{L}\p{N}][-‐‑–—]+$|\s?[–—]+$|--$/u;
const CLAUSE_BREAK = /[,;:，、；：][\s"'”’»)\]]*$/u;

/** Lowercase, fold apostrophes, strip surrounding punctuation. */
export function normalizeToken(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/** A word that takes part in matching. */
export interface Token {
  /** Index into the words array. */
  index: number;
  norm: string;
  speaker: number;
  start: number;
  end: number;
  /** Ends a sentence (. ! ?). */
  sentenceEnd: boolean;
  /** Trails off: "...", "—", or a cut-off word ("dec-"). */
  trailing: boolean;
  /** Cut-off word ("th-", "dec—"). */
  fragment: boolean;
  /** Comma, semicolon or similar after the word. */
  clauseBreak: boolean;
  /** A filler / placeholder sits between this token and the previous one. */
  fillerBefore: boolean;
  numeric: boolean;
}

export function sameSpeaker(a: number, b: number): boolean {
  return a === b || a < 0 || b < 0;
}

export function tokenize(words: Word[]): Token[] {
  const tokens: Token[] = [];
  let fillerPending = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.deleted) continue;
    if (isDisfluencyPlaceholder(w.text) || isFillerWord(w.text)) {
      fillerPending = true;
      continue;
    }
    const norm = normalizeToken(w.text);
    const raw = w.text.trim();
    if (!norm) {
      // A stand-alone "—", "…" or "," (common in imported subtitles)
      // punctuates the word before it.
      const prev = tokens[tokens.length - 1];
      if (prev && raw) {
        if (/^[-‐‑–—]+$|\.\.\.|…/u.test(raw)) prev.trailing = true;
        else if (SENTENCE_END.test(raw)) prev.sentenceEnd = true;
        if (CLAUSE_BREAK.test(raw)) prev.clauseBreak = true;
      }
      continue;
    }
    const fragment = /[\p{L}][-‐‑–—]+$/u.test(raw);
    const ellipsis = ELLIPSIS.test(raw);
    tokens.push({
      index: i,
      norm,
      speaker: w.speaker,
      start: w.start,
      end: w.end,
      sentenceEnd: !ellipsis && SENTENCE_END.test(raw),
      trailing: ellipsis || DASH_END.test(raw),
      fragment,
      clauseBreak: CLAUSE_BREAK.test(raw),
      fillerBefore: fillerPending,
      // `norm` starts and ends with a letter or digit, so this is "4", "4.5", "10:30".
      numeric: /^[\p{N}.,:]+$/u.test(norm) || NUMBER_WORDS.has(norm),
    });
    fillerPending = false;
  }
  return tokens;
}

/** Whether `a` (earlier) and `b` (later) say the same word. */
export function tokensMatch(a: Token, b: Token): boolean {
  if (a.norm === b.norm) return true;
  // "th-" → "the", "dec—" → "decided".
  return a.fragment && b.norm.length > a.norm.length && b.norm.startsWith(a.norm);
}

/** Silence between two consecutive tokens. */
export function gapBetween(a: Token, b: Token): number {
  return Math.max(0, b.start - a.end);
}

/** Whether something marks a break between tokens[i - 1] and tokens[i]. */
export function breakBefore(tokens: Token[], i: number, s: RetakeSettings): boolean {
  if (i <= 0) return true;
  const prev = tokens[i - 1];
  const cur = tokens[i];
  return (
    prev.clauseBreak ||
    prev.trailing ||
    prev.sentenceEnd ||
    cur.fillerBefore ||
    gapBetween(prev, cur) >= s.breakPauseS
  );
}

/** Half-open [from, to) runs of token indices that read as one sentence. */
export function segmentTokens(tokens: Token[], s: RetakeSettings): Array<[number, number]> {
  const segments: Array<[number, number]> = [];
  let from = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const ends =
      !next ||
      t.sentenceEnd ||
      t.trailing ||
      !sameSpeaker(t.speaker, next.speaker) ||
      gapBetween(t, next) >= s.segmentPauseS;
    if (ends) {
      segments.push([from, i + 1]);
      from = i + 1;
    }
  }
  return segments;
}

/** Matching units for segment similarity: words, or single Han characters. */
export function units(tokens: Token[], from: number, to: number): string[] {
  const out: string[] = [];
  for (let i = from; i < to; i++) {
    const norm = tokens[i].norm;
    if (HAN.test(norm)) {
      for (const ch of norm) if (/[\p{L}\p{N}]/u.test(ch)) out.push(ch);
    } else {
      out.push(norm);
    }
  }
  return out;
}

export function commonPrefix(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/** Length of the longest common subsequence. */
export function lcsLength(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  let cur = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}
