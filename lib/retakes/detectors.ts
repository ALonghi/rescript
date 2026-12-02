/**
 * The three detectors — repeats, restarts within a sentence, retakes across
 * sentences — each turning tokens into candidate cuts (see ./index.ts).
 */
import type { Word } from "../types";
import {
  HAN,
  breakBefore,
  commonPrefix,
  gapBetween,
  lcsLength,
  sameSpeaker,
  tokensMatch,
  units,
  type Token,
} from "./tokens";
import type { RetakeKind, RetakeReason, RetakeSettings } from "./types";
import {
  CJK_STUTTER_CHARS,
  CONJUNCTIONS,
  GRAMMATICAL_DOUBLES,
  INTENTIONAL_PHRASES,
  INTENTIONAL_WORDS,
} from "./wordLists";

export interface Candidate {
  kind: RetakeKind;
  confidence: number;
  /** Token index range [cutFrom, keepFrom) is cut; [keepFrom, keepTo) kept. */
  cutFrom: number;
  keepFrom: number;
  keepTo: number;
  reason: RetakeReason;
  /** Detector order: retakes win over restarts over repeats on overlap. */
  priority: number;
}

function phraseText(words: Word[], tokens: Token[], from: number, to: number): string {
  const parts: string[] = [];
  for (let i = from; i < to; i++) parts.push(words[tokens[i].index].text.trim());
  return parts.join(HAN.test(parts.join("")) ? "" : " ");
}

function phraseNorm(tokens: Token[], from: number, n: number): string {
  const parts: string[] = [];
  for (let i = from; i < from + n; i++) parts.push(tokens[i].norm);
  return parts.join(" ");
}

/** Whether the repeat starting at `i` with phrase length `n` is likely deliberate. */
function isIntentionalRepeat(tokens: Token[], i: number, n: number): boolean {
  const phrase = phraseNorm(tokens, i, n);
  if (INTENTIONAL_PHRASES.has(phrase)) return true;
  if (n === 1 && INTENTIONAL_WORDS.has(phrase)) return true;
  // "again and again and again", "round and round and round".
  if (n === 2 && CONJUNCTIONS.has(tokens[i + 1].norm)) return true;
  for (let k = i; k < i + n; k++) if (tokens[k].numeric) return true;
  if (n === 1 && !tokens[i].fragment) {
    const norm = tokens[i].norm;
    // Single Han characters double as words (看看, 慢慢) far more than they stutter.
    if (HAN.test(norm) && [...norm].length === 1 && !CJK_STUTTER_CHARS.has(norm)) {
      return true;
    }
  }
  return false;
}

/** Copies of the phrase tokens[i, i+n) that follow it back to back. */
function countCopies(tokens: Token[], i: number, n: number, s: RetakeSettings): number {
  let copies = 1;
  for (;;) {
    const base = i + copies * n;
    if (base + n > tokens.length) break;
    let ok = gapBetween(tokens[base - 1], tokens[base]) <= s.maxRepeatGapS;
    for (let k = 0; ok && k < n; k++) {
      const a = tokens[i + (copies - 1) * n + k];
      const b = tokens[base + k];
      ok = tokensMatch(a, b) && sameSpeaker(tokens[i].speaker, b.speaker);
    }
    // Every token in the phrase must stay with one speaker.
    for (let k = 0; ok && k < n; k++) ok = sameSpeaker(tokens[i].speaker, tokens[i + k].speaker);
    if (!ok) break;
    copies++;
  }
  return copies;
}

export function findRepeats(words: Word[], tokens: Token[], s: RetakeSettings): Candidate[] {
  const out: Candidate[] = [];
  let i = 0;
  while (i < tokens.length) {
    // Prefer the phrase length that covers the most words; ties go short.
    let best: { n: number; copies: number } | null = null;
    for (let n = 1; n <= s.maxRepeatPhraseWords; n++) {
      if (i + 2 * n > tokens.length) break;
      const copies = countCopies(tokens, i, n, s);
      if (copies < 2) continue;
      if (!best || copies * n > best.copies * best.n) best = { n, copies };
    }
    if (!best) {
      i++;
      continue;
    }
    const { n, copies } = best;
    const keepFrom = i + (copies - 1) * n;
    const first = tokens[i];
    const lastOfFirst = tokens[i + n - 1];
    const fragment = n === 1 && first.fragment;

    let confidence: number | null = 0.85;
    if (!fragment && isIntentionalRepeat(tokens, i, n)) confidence = null;
    if (confidence !== null && n === 1 && !fragment && GRAMMATICAL_DOUBLES.has(first.norm)) {
      confidence = first.clauseBreak || first.trailing ? 0.6 : null;
    }
    if (confidence !== null && lastOfFirst.sentenceEnd) {
      // "No. No." and "Let's go. Let's go!" are emphasis; "We should. We
      // should go" is a false start (the retake detector usually has it).
      const bothComplete = tokens[keepFrom + n - 1].sentenceEnd;
      confidence = n === 1 || (n === 2 && bothComplete) ? null : n === 2 ? 0.5 : 0.8;
    }
    if (confidence !== null && fragment) confidence = 0.9;
    if (confidence !== null && gapBetween(lastOfFirst, tokens[i + n]) > 0.8) {
      confidence -= 0.1;
    }

    if (confidence !== null) {
      const shown = phraseText(words, tokens, keepFrom, keepFrom + n);
      out.push({
        kind: n === 1 ? "stutter" : "repeat",
        confidence,
        cutFrom: i,
        keepFrom,
        keepTo: keepFrom + n,
        reason: fragment
          ? { code: "partial-word", text: words[first.index].text.trim(), phrase: shown }
          : n === 1
            ? { code: "repeated-word", phrase: shown, count: copies }
            : { code: "repeated-phrase", phrase: shown, count: copies },
        priority: 2,
      });
      // The kept copy may itself start another pattern; resume there.
      i = keepFrom;
    } else {
      // Deliberate: skip the whole run so "no no no" isn't re-read as "no no".
      i += copies * n;
    }
  }
  return out;
}

/** Restarts inside one segment: "so the main thing, so the main reason is". */
export function findRestarts(
  words: Word[],
  tokens: Token[],
  segments: Array<[number, number]>,
  s: RetakeSettings
): Candidate[] {
  const out: Candidate[] = [];
  for (const [from, to] of segments) {
    let p = from;
    while (p < to) {
      let found: Candidate | null = null;
      const clauseStart = p === from || breakBefore(tokens, p, s);
      if (clauseStart) {
        for (let q = p + 2; q <= p + s.maxRestartWords && q < to && !found; q++) {
          let k = 0;
          while (p + k < q && q + k < to && tokensMatch(tokens[p + k], tokens[q + k])) k++;
          const extra = q - p - k;
          // Immediate repeats belong to findRepeats; need a real abandoned tail.
          if (k < 2 || extra < 1 || extra > k - 1) continue;
          const marked = breakBefore(tokens, q, s);
          if (k < s.minRestartMatchWords && !marked) continue;
          // "..., and I like dogs" coordinates; it doesn't restart.
          if (CONJUNCTIONS.has(tokens[q - 1].norm)) continue;
          // The phrase coming back a third time is a list or anaphora.
          const phrase = phraseNorm(tokens, p, k);
          let again = false;
          for (let r = q + k; r + k <= Math.min(to, q + k + s.maxRestartWords + k); r++) {
            if (phraseNorm(tokens, r, k) === phrase) again = true;
          }
          // Also look a segment ahead: "I like cats, I like dogs. I like birds."
          if (!again && to < tokens.length) {
            const nextTo = Math.min(tokens.length, to + s.maxRestartWords);
            for (let r = to; r + k <= nextTo; r++) {
              if (phraseNorm(tokens, r, k) === phrase) again = true;
            }
          }
          if (again) continue;
          let confidence = 0.55 + 0.1 * Math.min(k - 2, 3);
          if (marked) confidence += 0.1;
          found = {
            kind: "restart",
            confidence: Math.min(0.9, confidence),
            cutFrom: p,
            keepFrom: q,
            keepTo: q + k,
            reason: {
              code: "restart",
              phrase: phraseText(words, tokens, q, q + k),
              text: phraseText(words, tokens, p, q),
            },
            priority: 1,
          };
        }
      }
      if (found) {
        out.push(found);
        p = found.keepFrom;
      } else {
        p++;
      }
    }
  }
  return out;
}

interface RetakeLink {
  similarity: number;
  confidence: number;
}

/** Whether segment A (earlier) is a take that segment B (later) redoes. */
function compareTakes(
  tokens: Token[],
  a: [number, number],
  b: [number, number],
  after: [number, number] | undefined,
  s: RetakeSettings
): RetakeLink | null {
  const ua = units(tokens, a[0], a[1]);
  const ub = units(tokens, b[0], b[1]);
  if (ua.length < 2 || ub.length < 2) return null;
  if (a[1] - a[0] > s.maxRetakeWords) return null;

  // A cut-off last word still counts toward the prefix ("Today we tal-").
  let prefix = commonPrefix(ua, ub);
  const lastA = tokens[a[1] - 1];
  if (
    prefix === ua.length - 1 &&
    lastA.fragment &&
    ub[prefix] !== undefined &&
    ub[prefix].startsWith(ua[prefix])
  ) {
    prefix++;
  }
  if (prefix === 0) return null;

  const isPrefix = prefix === ua.length && ub.length > ua.length;
  const lcs = lcsLength(ua, ub);
  const simA = lcs / ua.length;
  const simB = lcs / ub.length;

  // The later take shouldn't be a mere fragment of the earlier one: then
  // the *later* segment is the false start.
  if (ub.length < ua.length * 0.6) return null;

  if (isPrefix) {
    let confidence = Math.min(0.9, 0.6 + 0.05 * ua.length);
    // "I agree. I agree with you." — a short complete sentence, then more.
    if (lastA.sentenceEnd && ua.length <= 3) confidence -= 0.1;
    return { similarity: 1, confidence };
  }

  const similar =
    (prefix >= 2 && simA >= s.retakeMinSimilarity) || (lcs >= 3 && simA >= 0.8);
  if (!similar) return null;

  const identical = lcs === ua.length && lcs === ub.length;
  if (identical) {
    // Two-word sentences said twice ("Let's go. Let's go!") are emphasis.
    return { similarity: 1, confidence: ua.length >= 3 ? 0.9 : 0.3 };
  }

  // Parallel sentences: same shape, different ending ("I went to Paris. I
  // went to London."). Both are complete, so neither is a retake.
  const onlyTailDiffers = lcs === prefix;
  if (onlyTailDiffers && tokens[a[1] - 1].sentenceEnd && Math.abs(ua.length - ub.length) <= 1) {
    return null;
  }
  // A third sentence with the same opening makes it a list — unless the
  // takes are near-identical, which is just a third take.
  if (after && simA < 0.8) {
    const uc = units(tokens, after[0], after[1]);
    if (commonPrefix(ub, uc) >= Math.min(prefix, 2) && commonPrefix(ua, uc) >= Math.min(prefix, 2)) {
      return null;
    }
  }

  let confidence = 0.4 + 0.45 * simA;
  if (lastA.trailing || lastA.fragment) confidence += 0.1;
  if (simB < 0.35) confidence -= 0.1;
  return { similarity: simA, confidence: Math.min(0.9, confidence) };
}

export function findRetakes(
  words: Word[],
  tokens: Token[],
  segments: Array<[number, number]>,
  s: RetakeSettings
): Candidate[] {
  /** Chains of segments: [firstCutSegment, keptSegment]. */
  type Chain = { first: number; keep: number; takes: number; similarity: number; confidence: number };
  const chains: Chain[] = [];

  for (let j = 1; j < segments.length; j++) {
    const b = segments[j];
    let link: { i: number; l: RetakeLink } | null = null;
    for (let i = j - 1; i >= 0 && i >= j - s.retakeLookbackSegments; i--) {
      const a = segments[i];
      if (!sameSpeaker(tokens[a[0]].speaker, tokens[b[0]].speaker)) break;
      if (gapBetween(tokens[a[1] - 1], tokens[b[0]]) > s.retakeMaxGapS) break;
      // Anything skipped over must be a short interjection ("Sorry.").
      if (i < j - 1) {
        const skipped = segments[i + 1];
        if (skipped[1] - skipped[0] > s.maxInterjectionWords) break;
      }
      const l = compareTakes(tokens, a, b, segments[j + 1], s);
      if (l) {
        link = { i, l };
        break;
      }
    }
    if (!link) continue;
    const prev = chains[chains.length - 1];
    if (prev && prev.keep >= link.i) {
      // B redoes a take that was itself the keeper of a chain: extend it.
      prev.first = Math.min(prev.first, link.i);
      prev.keep = j;
      prev.takes++;
      prev.similarity = Math.max(prev.similarity, link.l.similarity);
      prev.confidence = Math.max(prev.confidence, link.l.confidence);
    } else {
      chains.push({
        first: link.i,
        keep: j,
        takes: 2,
        similarity: link.l.similarity,
        confidence: link.l.confidence - (link.i < j - 1 ? 0.05 : 0),
      });
    }
  }

  return chains.map((c) => {
    const [keepFrom, keepTo] = segments[c.keep];
    return {
      kind: "retake" as const,
      confidence: c.confidence,
      cutFrom: segments[c.first][0],
      keepFrom,
      keepTo,
      reason: {
        code: "retake" as const,
        phrase: phraseText(words, tokens, keepFrom, Math.min(keepTo, keepFrom + 6)),
        count: c.takes,
        similarity: Math.round(c.similarity * 100) / 100,
      },
      priority: 0,
    };
  });
}
