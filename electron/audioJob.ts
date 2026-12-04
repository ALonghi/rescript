/**
 * The desktop engine's side of an export's audio preparation
 * (lib/audio/exportJob.ts): it probes the source, writes the gain envelope
 * and runs the loudness measuring pass with the native binary, in files the
 * main process names itself. The renderer only ever sends the validated
 * curve and target (`parseAudioRequest`), never a path or an argument.
 */
import { open, unlink, writeFile } from "node:fs/promises";
import { type HeldRange } from "../lib/exportArgs";
import { progressRatio } from "../lib/ffmpegProgress";
import type { AudioRequest } from "../lib/audio/exportGraph";
import { prepareAudioGraph, type PreparedAudio } from "../lib/audio/exportJob";
import { floatWavHeader } from "../lib/audio/wav";
import { nativeExportArgs, runFFmpeg, type RunOutcome } from "./ffmpegRunner";

/** A measuring or probing run that failed; carries the outcome for the caller's error mapping. */
export class AudioJobError extends Error {
  constructor(readonly outcome: Extract<RunOutcome, { ok: false }>) {
    super(outcome.detail);
    this.name = "AudioJobError";
  }
}

export interface NativeAudioJob extends PreparedAudio {
  /** Delete the files this job wrote. */
  dispose: () => Promise<void>;
}

export interface NativeAudioOptions {
  bin: string;
  /** The source on disk. */
  input: string;
  keepRanges: HeldRange[];
  editedDuration: number;
  request: AudioRequest | undefined;
  /** A fresh temp path with the given extension. */
  tempPath: (ext: string) => string;
  signal: AbortSignal;
  measureShare: number;
  onProgress: (ratio: number) => void;
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Already gone.
  }
}

/**
 * Prepare the audio graph natively. Throws {@link AudioJobError} when the
 * measuring pass fails (or is cancelled), and the fs error when a write fails;
 * either way nothing is left behind.
 */
export async function prepareNativeAudio(options: NativeAudioOptions): Promise<NativeAudioJob> {
  const { bin, input, keepRanges, editedDuration, request, tempPath, signal } = options;
  const written: string[] = [];
  const dispose = async () => {
    await Promise.all(written.map(removeQuietly));
  };
  try {
    const prepared = await prepareAudioGraph(
      request,
      keepRanges,
      {
        sourcePath: input,
        probeSource: async () => {
          const lines: string[] = [];
          // No output: ffmpeg prints the input dump and exits non-zero, which is fine.
          await runFFmpeg(bin, ["-i", input], { signal, onStderrLine: (l) => lines.push(l) });
          return lines.join("\n");
        },
        writeEnvelope: async (samples, rate) => {
          const path = tempPath(".wav");
          written.push(path);
          const handle = await open(path, "w");
          try {
            await handle.write(floatWavHeader(samples.length, rate));
            await handle.write(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
          } finally {
            await handle.close();
          }
          return path;
        },
        measure: async (plan, onRatio) => {
          const graphPath = tempPath(".txt");
          written.push(graphPath);
          await writeFile(graphPath, plan.filter, "utf8");
          const lines: string[] = [];
          const outcome = await runFFmpeg(bin, nativeExportArgs(input, graphPath, plan, "-"), {
            signal,
            onStderrLine: (l) => lines.push(l),
            // Audio alone: its output time is the measured audio's.
            onProgress: ({ seconds }) => {
              if (seconds !== null) onRatio(progressRatio(seconds, editedDuration));
            },
          });
          if (!outcome.ok) throw new AudioJobError(outcome);
          return lines.join("\n");
        },
      },
      { measureShare: options.measureShare, onProgress: options.onProgress }
    );
    return { ...prepared, dispose };
  } catch (err) {
    await dispose();
    throw err;
  }
}
