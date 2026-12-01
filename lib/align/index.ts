/**
 * Word-timestamp refinement against voice activity.
 *
 * Whisper derives word timestamps by running DTW over the decoder's
 * cross-attention, and the result runs late. The error is not a constant offset:
 * on a 24 s test clip (2 s of digital silence at each end, so both endpoints are
 * unambiguous ground truth) the transcript trailed the audio by 0.34 s at t=2 s
 * but only 0.01 s at t=22 s, decaying steeply over the first few seconds. A
 * single global shift therefore under-corrects the opening and over-corrects the
 * tail. The bias survives every knob in the decode path — VAD slicing, the
 * Whisper lead pad, chunk length, decoder quantization — so it has to be
 * corrected after decoding.
 *
 * We already know where speech is: the per-frame VAD flags computed to slice the
 * audio. So:
 *
 * 1. `buildSpeechAnchors` matches each pause-adjacent word start to a VAD speech
 *    onset, giving a list of (decoded time → observed time) pairs.
 * 2. `alignWordsToSpeech` interpolates the correction linearly between those
 *    anchors, holding it constant outside them, which tracks the decay instead of
 *    assuming it away. Guards keep the map strictly increasing.
 * 3. `snapWordsToSpeech` then nudges remaining starts onto nearby onsets.
 *
 * Only *starts* are snapped, and only onsets are used as anchors. Silero holds a
 * speech flag for ~150 ms after speech actually stops, so anchoring word ends to
 * VAD offsets pushed the final word 0.16 s past the true end of the audio.
 *
 * `estimateSpeechLag` remains as the fallback for clips with too few pauses to
 * anchor. Everything here is pure and takes the frame flags directly, so it can
 * be tested without loading a model.
 *
 * One module per stage: `envelope.ts` (loudness), `edges.ts` (VAD edges),
 * `lag.ts` (global shift), `anchors.ts` (drift curve) and `words.ts` (snapping
 * and repair). This index composes them and exports only what callers use;
 * tests of a single stage import that stage's module.
 */
import type { Word } from "../types";
import { VAD_SAMPLE_RATE } from "../vad";
import { MIN_ANCHORS, buildSpeechAnchors, correctionAt, refineOnsets } from "./anchors";
import { speechEdgesFromFrames } from "./edges";
import { speechEnvelope } from "./envelope";
import { estimateLagFromEnvelope, estimateSpeechLag } from "./lag";
import type { AlignOptions } from "./options";
import { normalizeWords, repairCollapsedWords, snapWordsToSpeech } from "./words";

/**
 * Correct Whisper's late word timestamps against the audio.
 *
 * Interpolates the correction between matched pause anchors so the decay across
 * the clip is tracked rather than averaged away, then snaps remaining starts onto
 * nearby onsets. Falls back to a single global shift when there are too few
 * anchors to describe a curve. Returns new Word objects; the input is untouched.
 */
export function alignWordsToSpeech(
  words: Word[],
  speechFrames: boolean[],
  options: AlignOptions = {}
): Word[] {
  if (words.length === 0) return [];
  const { audio, sampleRate = VAD_SAMPLE_RATE } = options;
  const edges = speechEdgesFromFrames(speechFrames, options);
  // With audio we can do two things the VAD flags alone cannot: estimate the
  // shift from loudness rises (the VAD-mask score goes flat on speech that never
  // pauses, and silently returns ~0), and pull each onset back off the vowel onto
  // the fricative that actually starts the word.
  const env = audio ? speechEnvelope(audio, sampleRate) : null;
  const resolved: AlignOptions = env
    ? { ...options, onsets: refineOnsets(edges.onsets, env) }
    : options;
  const lag = env
    ? estimateLagFromEnvelope(words, env, options)
    : estimateSpeechLag(words, speechFrames, options);
  const anchors = buildSpeechAnchors(words, speechFrames, lag, resolved);
  const usable = anchors.length >= MIN_ANCHORS ? anchors : [];
  const warped = words.map((w) => ({
    ...w,
    start: w.start - correctionAt(usable, lag, w.start),
    end: w.end - correctionAt(usable, lag, w.end),
  }));
  const snapped = snapWordsToSpeech(warped, speechFrames, resolved);
  return repairCollapsedWords(snapped, env, options);
}

/**
 * Fixed lead subtracted from every word at the end of the timing pipeline.
 *
 * This is a perceptual nudge, not a measured correction — against acoustic
 * ground truth it slightly *increases* absolute error. A highlight that lands a
 * touch early reads as in sync; one that lands a touch late reads as lagging,
 * and the two are not equally forgiving.
 *
 * It survived the move to CTC alignment: measurement removed the part of the old
 * lead that compensated for a late reference (Silero raises its speech flag
 * ~40 ms after speech starts), but not the asymmetry in how early and late read.
 * Words still came back reading a hair late once alignment was doing its job.
 *
 * Tuned by ear, so expect this number to move — the VAD-only pipeline used 80 ms.
 * It is applied uniformly, so raising it never breaks relative timing; it only
 * trades "reads late" for "reads early", and the tests bound it rather than pin
 * it for that reason.
 */
export const ALIGN_LEAD_S = 0.08;

/**
 * Shift every word earlier by `leadS`, uniformly.
 *
 * Applied last, after disfluency placeholders, for two reasons: a uniform shift
 * over the finished list preserves every relative gap (placeholders included),
 * and nothing downstream can snap the nudge back onto an onset the way it could
 * when this lived inside {@link alignWordsToSpeech}.
 *
 * Both edges move together — leading only the starts would stretch every word by
 * `leadS` and eventually overlap its neighbour.
 */
export function applyAlignLead(
  words: Word[],
  leadS = ALIGN_LEAD_S,
  options: AlignOptions = {}
): Word[] {
  const { minWordS = 0.02, duration = 0 } = options;
  const out = words.map((w) => ({ ...w }));
  if (leadS === 0 || out.length === 0) return out;
  for (const w of out) {
    w.start -= leadS;
    w.end -= leadS;
  }
  // Clamps starts back to 0 and keeps the ordering and minimum-length guards.
  return normalizeWords(out, minWordS, duration);
}


export type { AlignOptions } from "./options";
export { speechEnvelope, type SpeechEnvelope } from "./envelope";
