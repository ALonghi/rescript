/**
 * Word timing after ASR: the VAD/envelope correction, then CTC forced alignment
 * with a language-matched aligner when one exists.
 */
import { AutoProcessor, AutoModelForCTC, AutoTokenizer, env } from "@huggingface/transformers";
import { ModelManager, type ModelDefinition } from "weightlift";
import { isTransformersModelCached, transformersProgress } from "weightlift/transformers";
import { en } from "@/lib/i18n/messages/en";
import type { Word } from "@/lib/types";
import { ALIGN_LEAD_S, alignWordsToSpeech, applyAlignLead, speechEnvelope } from "@/lib/align";
import { ALIGN_MODELS, alignModelFor, type AlignModelInfo } from "@/lib/alignModels";
import { insertDisfluencyPlaceholders } from "@/lib/disfluencies";
import {
  alignBatch,
  expandToAcoustics,
  groupWordsForAlignment,
  ctcVocabFromTokenizer,
  type CtcEmission,
  type CtcTokenizerLike,
  type CtcVocab,
} from "@/lib/forcedAlign";
import type { TranscriptLanguage } from "@/lib/languages";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { post } from "./progress";

/** Viterbi needs a frames x tokens lattice, so alignment runs in bounded batches. */
const ALIGN_BATCH_MAX_S = 20;
/** Context either side of a batch, so edge words are not clipped. */
const ALIGN_BATCH_PAD_S = 0.2;

type Aligner = {
  processor: Awaited<ReturnType<typeof AutoProcessor.from_pretrained>>;
  model: Awaited<ReturnType<typeof AutoModelForCTC.from_pretrained>>;
  vocab: CtcVocab;
};

/**
 * The aligner gets its own registry rather than joining `models`.
 *
 * It is a different family — an acoustic aligner, not a transcriber, and not
 * something the user picks — but the deciding factor is lifecycle. The ASR
 * registry exists under a WebGPU→WASM fallback policy whose recovery step is
 * `unloadAll()`. The aligner never asks for a device, so transformers.js runs it
 * on WASM (`DEFAULT_DEVICE`), where a lost GPU cannot touch it. Sharing the
 * registry meant a GPU loss threw away perfectly good WASM weights.
 *
 * Multiple language-specific CTC models are registered; only the one for the
 * active transcript language is loaded.
 */
function buildAlignerRegistry(): Record<string, ModelDefinition<Aligner>> {
  const byId = new Map<string, AlignModelInfo>();
  for (const info of Object.values(ALIGN_MODELS)) {
    if (!byId.has(info.id)) byId.set(info.id, info);
  }
  return Object.fromEntries(
    [...byId.entries()].map(([id, info]) => [id, alignerModel(info)])
  );
}

const aligners = new ModelManager({ models: buildAlignerRegistry() });

/**
 * The CTC acoustic model that places word boundaries, as a weightlift
 * definition so its bytes are tracked like the ASR models rather than
 * downloading silently behind an "Aligning words…" label.
 *
 * Not `transformersModel()`: that builds a `pipeline()`, and this needs the
 * processor, model and tokenizer separately. The progress wiring is the same.
 *
 * q4 is used throughout: English wav2vec2 is ~86 MB; MMS / Chinese XLS-R are
 * ~240 MB. fp16 fails to load on onnxruntime-web.
 */
function alignerModel(info: AlignModelInfo): ModelDefinition<Aligner> {
  return {
    isCached: () =>
      isTransformersModelCached(info.id, {
        cacheKey: env.cacheKey ?? "transformers-cache",
      }),
    // Only the model owns ONNX sessions; the processor and vocab are plain JS.
    dispose: async ({ model }) => {
      await model.dispose();
    },
    load: async ({ progress }) => {
      const progress_callback = transformersProgress(progress);
      const [processor, model, tokenizer] = await Promise.all([
        AutoProcessor.from_pretrained(info.id, { progress_callback }),
        AutoModelForCTC.from_pretrained(info.id, {
          dtype: "q4",
          progress_callback,
        }),
        AutoTokenizer.from_pretrained(info.id, { progress_callback }),
      ]);
      const vocab = ctcVocabFromTokenizer(
        // Tokenizer internals are untyped in transformers.js.
        tokenizer as unknown as CtcTokenizerLike,
        info.normalize
      );
      return { processor, model, vocab };
    },
  };
}

export function getAligner(language: TranscriptLanguage): Promise<Aligner> {
  const info = alignModelFor(language);
  if (!info) {
    return Promise.reject(new Error(`No CTC aligner for language: ${language}`));
  }
  return aligners.load<Aligner>(info.id);
}

/** Per-frame log-probabilities for one slice of audio. */
async function ctcEmission(aligner: Aligner, slice: Float32Array): Promise<CtcEmission> {
  const inputs = await aligner.processor(slice);
  /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
  const { logits } = await (aligner.model as any)(inputs);
  const [, frames, vocab] = logits.dims as number[];
  const data = logits.data as Float32Array;
  // The model emits raw scores; Viterbi needs log-probabilities.
  const logProbs = new Float32Array(frames * vocab);
  for (let t = 0; t < frames; t++) {
    const row = t * vocab;
    let max = -Infinity;
    for (let v = 0; v < vocab; v++) if (data[row + v] > max) max = data[row + v];
    let sum = 0;
    for (let v = 0; v < vocab; v++) sum += Math.exp(data[row + v] - max);
    const logSumExp = max + Math.log(sum);
    for (let v = 0; v < vocab; v++) logProbs[row + v] = data[row + v] - logSumExp;
  }
  return { logProbs, frames, vocab };
}

/**
 * Replace decoded word timings with boundaries measured against the audio.
 *
 * Incoming timestamps (Whisper DTW or Parakeet TDT) are only used to decide
 * which words go in which batch. Any batch that fails to align keeps the
 * timings it came in with, so a bad slice costs accuracy on those words rather
 * than losing them.
 */
async function forceAlign(
  words: Word[],
  audio: Float32Array,
  duration: number,
  language: TranscriptLanguage
): Promise<Word[]> {
  const info = alignModelFor(language);
  if (!info) return words;

  // Subscribe only while we are actually waiting. The aligner also warms in the
  // background during transcription, and those bytes must not fight the
  // "Transcribing…" line — but a wait here is worth a bar, since a cold cache
  // otherwise looks like a hang. Scoping the subscription to the await is the
  // whole gate: no shared flag to get out of step if this is ever re-entered.
  let aligner: Aligner;
  const report = (rec: ReturnType<typeof aligners.status>) => {
    if (rec.status !== "loading") return;
    post({
      type: "progress",
      message:
        rec.fromCache === true
          ? en["progress.loadingAlignCache"]
          : en["progress.downloadingAlign"],
      value: rec.indeterminate ? null : rec.percent,
    });
  };
  const unsubscribe = aligners.subscribe((snap) => report(snap.models[info.id]));
  // subscribe() only fires on the next change, so prime from current state: a
  // load that has started but not yet received its first byte would otherwise
  // leave the UI sitting on "Transcribing…".
  report(aligners.status(info.id));
  try {
    aligner = await getAligner(language);
  } finally {
    unsubscribe();
  }
  // Switch off the download label as soon as the weights are in hand.
  post({ type: "progress", message: en["progress.aligning"], value: 0 });
  const batches = groupWordsForAlignment(words, ALIGN_BATCH_MAX_S);
  const out: Word[] = [];
  let done = 0;

  for (const batch of batches) {
    const from = Math.max(0, batch[0].start - ALIGN_BATCH_PAD_S);
    const to = Math.min(duration, batch[batch.length - 1].end + ALIGN_BATCH_PAD_S);
    const startSample = Math.floor(from * VAD_SAMPLE_RATE);
    const endSample = Math.min(audio.length, Math.ceil(to * VAD_SAMPLE_RATE));
    const slice = audio.slice(startSample, endSample);
    let aligned: Word[] | null = null;
    if (slice.length > VAD_SAMPLE_RATE / 10) {
      try {
        const emission = await ctcEmission(aligner, slice);
        aligned = alignBatch(
          batch,
          emission,
          startSample / VAD_SAMPLE_RATE,
          slice.length / VAD_SAMPLE_RATE,
          aligner.vocab
        );
      } catch (err) {
        console.warn("Forced alignment failed for one batch; keeping decoded times.", err);
      }
    }
    out.push(...(aligned ?? batch));
    done++;
    post({ type: "progress", message: en["progress.aligning"], value: done / batches.length });
  }
  return out;
}

/**
 * Shared post-ASR timing pass for Whisper and Parakeet.
 *
 * 1. VAD / loudness-envelope heuristic (language-agnostic fallback and batch seed)
 * 2. CTC forced alignment when a model exists for `language`
 * 3. Envelope edge expansion of peaky CTC spans
 * 4. Disfluency placeholders (after alignment — "..." has no CTC spelling)
 */
export async function refineWordTimestamps(
  words: Word[],
  speechFrames: boolean[],
  audio: Float32Array,
  duration: number,
  language: TranscriptLanguage
): Promise<Word[]> {
  let out = alignWordsToSpeech(words, speechFrames, {
    duration,
    audio,
    sampleRate: VAD_SAMPLE_RATE,
  });

  if (alignModelFor(language)) {
    try {
      const measured = await forceAlign(out, audio, duration, language);
      out = expandToAcoustics(measured, speechEnvelope(audio, VAD_SAMPLE_RATE));
    } catch (err) {
      console.warn("Forced alignment unavailable; using VAD-corrected times.", err);
    }
  }

  const withPauses = insertDisfluencyPlaceholders(out, speechFrames, { duration });
  // Last, so the placeholders move with the words around them.
  return applyAlignLead(withPauses, ALIGN_LEAD_S, { duration });
}
