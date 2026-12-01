/** The Whisper transcription run (transformers.js), segment by segment with streaming. */
import { WhisperTextStreamer } from "@huggingface/transformers";
import { en } from "@/lib/i18n/messages/en";
import type { Word } from "@/lib/types";
import type { WhisperModel } from "@/lib/models";
import { cleanTranscript } from "@/lib/hallucinations";
import { alignModelFor } from "@/lib/alignModels";
import type { TranscriptLanguage } from "@/lib/languages";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { isWebGpuDeviceLostError } from "@/lib/webgpu";
import { getAligner, refineWordTimestamps } from "./alignment";
import { currentAsrDevice, fallbackAsrToWasm, getAsr, releaseAsr } from "./asrModels";
import { wordsFromChunks, type AsrChunk } from "@/lib/asrWords";
import { finishWithDiarization, getDiarizer } from "./diarization";
import { post, postLive, postPartial } from "./progress";
import { detectSpeechSegments, getVad } from "./speech";

/**
 * Whisper often emits EOS after the first speaker when a VAD slice starts on
 * speech with no leading silence. Prepend this much zero-pad before decode
 * (timestamps are remapped so the pad does not shift the timeline).
 */
const WHISPER_LEAD_PAD_S = 0.5;

export async function runWhisper(
  audio: Float32Array,
  duration: number,
  choice: WhisperModel,
  transcriptLanguage: TranscriptLanguage
): Promise<Word[]> {
  // Overlap Whisper + Silero downloads; diarizer and language-matched aligner
  // warm in the background so both are cached by the time the transcript lands.
  getDiarizer().catch(() => {});
  if (alignModelFor(transcriptLanguage)) {
    getAligner(transcriptLanguage).catch(() => {});
  }
  const [asr, vad] = await Promise.all([getAsr(choice), getVad()]);
  let transcriber = asr;

  post({ type: "progress", message: en["progress.detectingSpeech"], value: 0 });
  const { segments: speechSegments, frames: speechFrames } =
    await detectSpeechSegments(audio, vad);

  const speechSamples = speechSegments.reduce(
    (n, s) => n + (s.endSample - s.startSample),
    0
  );

  post({ type: "progress", message: en["progress.transcribing"], value: 0 });

  let partial = "";
  // Use 29s instead of 30: transformers.js has a known word-timestamp bug
  // at exactly chunk_length_s=30 (#1357 / #1358); 29 is the common workaround.
  const chunkLength = 29;
  const stride = 5;
  const timePrecision =
    // @ts-expect-error feature_extractor config is untyped
    (transcriber.processor.feature_extractor.config.chunk_length ?? 30) /
    // @ts-expect-error model config is untyped
    (transcriber.model.config.max_source_positions ?? 1500);

  let speechDone = 0;
  let transcribed = 0;
  let chunkFloor = 0;
  let chunkTokens = 0;
  let avgChunkDelta =
    speechSamples > 0
      ? Math.min(0.15, ((chunkLength - stride) * VAD_SAMPLE_RATE) / speechSamples)
      : 0.05;

  const reportProgress = (segmentLocalT: number, segmentSamples: number) => {
    const local = Math.min(
      segmentSamples,
      Math.max(0, segmentLocalT * VAD_SAMPLE_RATE)
    );
    const next = Math.max(
      transcribed,
      Math.min(1, speechSamples > 0 ? (speechDone + local) / speechSamples : 1)
    );
    const realDelta = next - chunkFloor;
    if (realDelta > 0) avgChunkDelta = avgChunkDelta * 0.5 + realDelta * 0.5;
    chunkFloor = next;
    chunkTokens = 0;
    transcribed = next;
    postLive({ type: "progress", message: en["progress.transcribing"], value: transcribed });
  };

  /** Nudge the bar forward between chunk boundaries as tokens stream in. */
  const interpolateProgress = () => {
    chunkTokens++;
    // n/(n+8): 0.11 at token 1, 0.5 at token 8, 0.9 at token 72 — strictly
    // increasing, so it can never get stuck as long as tokens keep coming.
    const frac = chunkTokens / (chunkTokens + 8);
    const interpolated = Math.min(0.999, chunkFloor + frac * avgChunkDelta);
    if (interpolated > transcribed) {
      transcribed = interpolated;
      postLive({ type: "progress", message: en["progress.transcribing"], value: transcribed });
    }
  };

  const asrOptions = {
    chunk_length_s: chunkLength,
    stride_length_s: stride,
    return_timestamps: "word" as const,
    // Anti-repetition: Whisper-base on multi-minute audio often falls into
    // loops like "little bit of a little bit of a…" near chunk boundaries
    // or silence. Keep penalty mild — 1.15 truncates multi-speaker clips
    // mid-utterance (second speaker dropped on continuous speech).
    no_repeat_ngram_size: 4,
    repetition_penalty: 1.05,
    // Plain decoding — no forced decoder prefix. Priming the decoder collapses
    // short VAD segments on every model here, whether with Whisper's
    // <|startofprev|> filler prompt or CrisperWhisper's mode tags. See the note
    // above MODELS in lib/models.ts; vad-regression-test.ts guards it.
    language: transcriptLanguage,
  };

  const rawWords: Word[] = [];
  const leadPadSamples = Math.floor(WHISPER_LEAD_PAD_S * VAD_SAMPLE_RATE);
  for (const seg of speechSegments) {
    const segmentSamples = seg.endSample - seg.startSample;
    // Copy into a fresh buffer with leading silence. Views with a non-zero
    // byteOffset have caused incomplete ASR with onnxruntime-web; starting
    // mid-speech with no lead-in also drops later speakers on mixed clips.
    const slice = new Float32Array(leadPadSamples + segmentSamples);
    slice.set(audio.subarray(seg.startSample, seg.endSample), leadPadSamples);
    const sliceDuration = slice.length / VAD_SAMPLE_RATE;
    const offsetS = seg.startSample / VAD_SAMPLE_RATE - WHISPER_LEAD_PAD_S;

    // Snapshot progress so a failed WebGPU attempt can be rolled back before
    // the WASM retry of this same segment.
    const partialBefore = partial;
    const progressBefore = { transcribed, chunkFloor, chunkTokens };

    const runSlice = async () => {
      // Each generate() window consumes `chunkLength - 2 * stride` seconds of
      // new audio, and the streamer's timestamps rewind to ~0 when the next
      // window starts. A timestamp lower than the last one seen marks that
      // boundary; accumulate the offset to recover segment-local time.
      const windowJumpS = chunkLength - 2 * stride;
      let windowOffsetS = 0;
      let lastChunkStartT = 0;
      const tokenizer = transcriber.tokenizer as ConstructorParameters<
        typeof WhisperTextStreamer
      >[0];
      const streamer = new WhisperTextStreamer(tokenizer, {
        skip_prompt: true,
        time_precision: timePrecision,
        on_chunk_start: (t: number) => {
          if (t < lastChunkStartT) windowOffsetS += windowJumpS;
          lastChunkStartT = t;
          reportProgress(
            Math.max(0, windowOffsetS + t - WHISPER_LEAD_PAD_S),
            segmentSamples
          );
        },
        callback_function: (text: string) => {
          partial += text;
          postPartial(partial);
          interpolateProgress();
        },
      });
      const output = await transcriber(slice, { ...asrOptions, streamer });
      const result = Array.isArray(output) ? output[0] : output;
      return (result.chunks ?? []) as AsrChunk[];
    };

    let chunks: AsrChunk[];
    try {
      chunks = await runSlice();
    } catch (err) {
      // Windows screen lock tears down WebGPU mid-OrtRun. Fall back to WASM
      // and retry this segment once so the job can finish.
      if (currentAsrDevice() !== "webgpu" || !isWebGpuDeviceLostError(err)) throw err;
      console.warn(
        "WebGPU lost during transcription (often after screen lock); falling back to WASM.",
        err
      );
      partial = partialBefore;
      transcribed = progressBefore.transcribed;
      chunkFloor = progressBefore.chunkFloor;
      chunkTokens = progressBefore.chunkTokens;
      postPartial(partial);
      await fallbackAsrToWasm();
      transcriber = await getAsr(choice);
      chunks = await runSlice();
    }

    const words = wordsFromChunks(chunks, offsetS, sliceDuration, duration);
    // A segment that decodes to nothing is the signature of a model or prompt
    // that has collapsed on this slice — the timeline fills with "..." VAD
    // placeholders and the transcript silently loses a stretch of speech. It is
    // indistinguishable from genuine silence downstream, so say so here, and
    // report enough to tell "ASR returned nothing" apart from "words were
    // produced and then dropped in post-processing".
    if (chunks.length === 0 || words.length === 0) {
      console.warn(
        `[asr] ${choice}: segment ${offsetS.toFixed(2)}s +${sliceDuration.toFixed(2)}s ` +
          `produced ${chunks.length} chunk(s) → ${words.length} word(s).`,
        chunks.length > 0
          ? { text: chunks.map((c) => c.text).join(""), chunks }
          : "(model returned no chunks)"
      );
    }
    rawWords.push(...words);
    speechDone += segmentSamples;
    reportProgress(0, 0);
  }

  await releaseAsr(choice);

  // Post-process: collapse leftover n-gram loops and drop known hallucination
  // phrases ("I'm sorry", "thanks for watching", …) that slip past decoding.
  const cleaned = cleanTranscript(rawWords);
  const words = await refineWordTimestamps(
    cleaned,
    speechFrames,
    audio,
    duration,
    transcriptLanguage
  );

  return finishWithDiarization(words, audio);
}
