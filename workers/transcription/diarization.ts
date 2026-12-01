/** Speaker diarization with pyannote segmentation, windowed over the recording. */
import { AutoProcessor, AutoModelForAudioFrameClassification } from "@huggingface/transformers";
import { en } from "@/lib/i18n/messages/en";
import type { Word } from "@/lib/types";
import {
  assignSpeakers,
  diarizationWindows,
  stitchDiarizationWindows,
  type DiarizationSegment,
  type DiarizationWindow,
} from "@/lib/diarize";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { post, postLive } from "./progress";

const DIARIZATION_MODEL = "onnx-community/pyannote-segmentation-3.0";

type Diarizer = {
  processor: Awaited<ReturnType<typeof AutoProcessor.from_pretrained>>;
  model: Awaited<ReturnType<typeof AutoModelForAudioFrameClassification.from_pretrained>>;
};

/**
 * Load the diarization model. Started in the background while Whisper is
 * still transcribing, so the (small) speaker model is downloaded, cached,
 * and ready by the time the transcript lands — closing the tab right after
 * transcription no longer leaves it uncached for the next session. No
 * progress is posted here to avoid interleaving with transcription progress.
 */
let diarizerPromise: Promise<Diarizer> | null = null;
export function getDiarizer(): Promise<Diarizer> {
  if (!diarizerPromise) {
    diarizerPromise = (async () => {
      const processor = await AutoProcessor.from_pretrained(DIARIZATION_MODEL, {});
      const model = await AutoModelForAudioFrameClassification.from_pretrained(
        DIARIZATION_MODEL,
        { dtype: "fp32" }
      );
      return { processor, model };
    })();
    diarizerPromise.catch(() => {
      diarizerPromise = null;
    });
  }
  return diarizerPromise;
}

/**
 * Segment the whole recording, one bounded window at a time.
 *
 * Feeding the model the entire file was the app's largest allocation by a wide
 * margin — see the note at the top of lib/diarize.ts. Windowing keeps every
 * forward pass the same size whatever the duration; the price is that pyannote's
 * class indices are only meaningful within a pass, which is what the overlap and
 * `stitchDiarizationWindows` are for.
 */
async function diarize(audio: Float32Array): Promise<DiarizationSegment[]> {
  const { processor, model } = await getDiarizer();
  // post_process_speaker_diarization is specific to the PyAnnote processor
  // and is not part of the generic Processor typings.
  const pyannote = processor as unknown as {
    post_process_speaker_diarization: (
      logits: unknown,
      numSamples: number
    ) => DiarizationSegment[][];
  };

  const spans = diarizationWindows(audio.length, VAD_SAMPLE_RATE);
  const windows: DiarizationWindow[] = [];
  for (let i = 0; i < spans.length; i++) {
    const { startSample, endSample } = spans[i];
    // Fresh buffer rather than a subarray: non-zero byteOffset views have
    // produced wrong results from onnxruntime-web elsewhere in this worker.
    const slice = audio.slice(startSample, endSample);
    const inputs = await processor(slice);
    const { logits } = await model(inputs);
    windows.push({
      offsetS: startSample / VAD_SAMPLE_RATE,
      durationS: slice.length / VAD_SAMPLE_RATE,
      segments: pyannote.post_process_speaker_diarization(logits, slice.length)[0] ?? [],
    });
    postLive({
      type: "progress",
      message: en["progress.speakers"],
      value: (i + 1) / spans.length,
    });
  }
  return stitchDiarizationWindows(windows);
}

export async function finishWithDiarization(
  words: Word[],
  audio: Float32Array
): Promise<Word[]> {
  try {
    post({ type: "progress", message: en["progress.speakers"], value: 0 });
    const segments = await diarize(audio);
    assignSpeakers(words, segments);
  } catch (err) {
    console.warn("Speaker diarization failed; using a single speaker.", err);
  }
  return words;
}
