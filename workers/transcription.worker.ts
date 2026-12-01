/**
 * Transcription worker: runs entirely in the browser.
 *
 * 1. Silero VAD (energy fallback) finds speech segments; silence is skipped.
 * 2. ASR (Whisper via transformers.js, or Parakeet TDT v3 via parakeet.js)
 *    transcribes each segment with per-word timestamps, remapped onto the
 *    original timeline.
 * 3. CTC forced alignment (language-specific wav2vec2 / MMS) measures word
 *    boundaries against the audio; a VAD/envelope heuristic is the fallback.
 * 4. Pyannote segmentation 3.0 assigns a speaker to each word.
 *
 * ASR backends live in one weightlift ModelManager (download progress, cache
 * labeling, WebGPU→WASM fallback). The CTC aligner has its own registry so a
 * GPU loss does not unload WASM aligner weights. Weights land in Cache Storage
 * (Whisper, aligner) or IndexedDB (Parakeet); later runs are offline. ORT WASM
 * is served same-origin from /vendor/ort* .
 *
 * This file only routes the request and maps errors. The stages live in
 * ./transcription/: setup (runtime env), progress (messages to the main
 * thread), asrModels, speech (VAD), whisper and parakeet (the two ASR runs),
 * alignment and diarization. Pure word mapping is in lib/asrWords.ts.
 */
import "./transcription/setup";
import { en } from "@/lib/i18n/messages/en";
import type { Word, WorkerRequest } from "@/lib/types";
import { isParakeetModel, isWhisperModel, type ModelId } from "@/lib/models";
import type { TranscriptLanguage } from "@/lib/languages";
import { isNetworkError } from "@/lib/network";
import { isWebGpuDeviceLostError } from "@/lib/webgpu";
import { runParakeet } from "./transcription/parakeet";
import { cancelLive, post } from "./transcription/progress";
import { runWhisper } from "./transcription/whisper";

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { audio, duration, model, language } = event.data;
  try {
    const choice: ModelId = model ?? "base";
    const transcriptLanguage: TranscriptLanguage = language ?? "en";

    let words: Word[];
    if (isParakeetModel(choice)) {
      words = await runParakeet(audio, duration, transcriptLanguage);
    } else if (isWhisperModel(choice)) {
      words = await runWhisper(audio, duration, choice, transcriptLanguage);
    } else {
      throw new Error(`Unknown speech model: ${String(choice)}`);
    }

    // Drop anything still queued: a stale "Transcribing… 99%" landing after
    // "complete" would put the UI back into its busy state.
    cancelLive();
    post({ type: "complete", words });
  } catch (err) {
    console.error(err);
    cancelLive();
    if (isNetworkError(err)) {
      // The retries in installFetchRetry are already spent by here, so this is
      // a connection that stayed down. "Failed to fetch" is what the browser
      // says and it means nothing to the person waiting on a transcript — name
      // the download, and say that the finished files are kept so a retry
      // resumes rather than starting the gigabyte over.
      post({
        type: "error",
        message: en["error.modelDownload"],
        cause: "network",
      });
      return;
    }
    post({
      type: "error",
      message: isWebGpuDeviceLostError(err)
        ? en["error.gpuReset"]
        : err instanceof Error
          ? err.message
          : "Transcription failed.",
    });
  }
};
