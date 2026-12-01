/** The Parakeet TDT transcription run (parakeet.js), segment by segment. */
import { en } from "@/lib/i18n/messages/en";
import type { Word } from "@/lib/types";
import { cleanTranscript } from "@/lib/hallucinations";
import { alignModelFor } from "@/lib/alignModels";
import type { TranscriptLanguage } from "@/lib/languages";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { isWebGpuDeviceLostError } from "@/lib/webgpu";
import { getAligner, refineWordTimestamps } from "./alignment";
import {
  currentAsrDevice,
  fallbackAsrToWasm,
  getParakeet,
  releaseAsr,
  type ParakeetInstance,
} from "./asrModels";
import { wordsFromParakeet } from "@/lib/asrWords";
import { finishWithDiarization, getDiarizer } from "./diarization";
import { post, postLive, postPartial } from "./progress";
import { detectSpeechSegments, getVad } from "./speech";

export async function runParakeet(
  audio: Float32Array,
  duration: number,
  transcriptLanguage: TranscriptLanguage
): Promise<Word[]> {
  // Overlap diarizer (+ language-matched aligner) with Parakeet load.
  getDiarizer().catch(() => {});
  if (alignModelFor(transcriptLanguage)) {
    getAligner(transcriptLanguage).catch(() => {});
  }
  const [loaded, vad] = await Promise.all([getParakeet(), getVad()]);
  let model = loaded;

  post({ type: "progress", message: en["progress.detectingSpeech"], value: 0 });
  const { segments: speechSegments, frames: speechFrames } =
    await detectSpeechSegments(audio, vad);

  post({ type: "progress", message: en["progress.transcribing"], value: 0 });
  const speechSamples = speechSegments.reduce(
    (n, s) => n + (s.endSample - s.startSample),
    0
  );

  const rawWords: Word[] = [];
  let partial = "";
  let speechDone = 0;

  for (const seg of speechSegments) {
    const segmentSamples = seg.endSample - seg.startSample;
    // Fresh buffer: non-zero byteOffset views have caused incomplete ASR with
    // onnxruntime-web in the Whisper path; keep the same hygiene here.
    const slice = audio.slice(seg.startSample, seg.endSample);
    const sliceDuration = slice.length / VAD_SAMPLE_RATE;
    const offsetS = seg.startSample / VAD_SAMPLE_RATE;

    const runSlice = () =>
      model.transcribe(slice, VAD_SAMPLE_RATE, {
        returnTimestamps: true,
        timeOffset: 0,
      });

    let result: Awaited<ReturnType<ParakeetInstance["transcribe"]>>;
    try {
      result = await runSlice();
    } catch (err) {
      if (currentAsrDevice() !== "webgpu" || !isWebGpuDeviceLostError(err)) {
        throw err;
      }
      console.warn(
        "WebGPU lost during Parakeet transcription; reloading on WASM.",
        err
      );
      await fallbackAsrToWasm();
      model = await getParakeet();
      result = await runSlice();
    }

    rawWords.push(
      ...wordsFromParakeet(result.words ?? [], offsetS, sliceDuration, duration)
    );
    const piece = (result.utterance_text ?? "").trim();
    if (piece) {
      partial = partial ? `${partial} ${piece}` : piece;
      postPartial(partial);
    }

    speechDone += segmentSamples;
    const value =
      speechSamples > 0 ? Math.min(1, speechDone / speechSamples) : 1;
    postLive({ type: "progress", message: en["progress.transcribing"], value });
  }

  await releaseAsr("parakeet");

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
