/**
 * One native export render, ./media.ts's `export:render` job: the caption
 * files and the audio preparation (gain envelope, loudness measuring pass)
 * it needs, its chapters, the filtergraph, and the encoder attempts —
 * hardware first, software after — with the progress a bar needs, every
 * temp file but the output removed again however it ends.
 */
import { stat, unlink, writeFile } from "node:fs/promises";
import { ffmetadata } from "../lib/chapters";
import type { ExportRequest } from "../lib/exportRequest";
import { renderRatio } from "../lib/ffmpegProgress";
import { renderProgress } from "../lib/audio/exportJob";
import { UNPROCESSED_AUDIO } from "../lib/audio/exportGraph";
import {
  nativeExportArgs,
  prepareCaptionJob,
  runAttempts,
  type CaptionJob,
  type RunAttempt,
  type VideoStreamInfo,
} from "./ffmpegRunner";
import { AudioJobError, prepareNativeAudio, type NativeAudioJob } from "./audioJob";
import { configLabel, renderConfigs } from "./renderConfigs";
import { failFromRun, ioFail, type Fail } from "./mediaFailure";

export interface RenderJob {
  bin: string;
  /** The source, on disk. */
  input: string;
  request: ExportRequest;
  /** The bundled caption fonts; null leaves captions out. */
  captionFontsDir: string | null;
  /** A new temp path with extension `ext` ("" for a directory's). */
  tempPath: (ext: string) => string;
  signal: AbortSignal;
  /** The source's video stream (codec, size), probed once per media. */
  probeVideo: () => Promise<VideoStreamInfo | null>;
  /** How far along it is, 0–1: a few hundred updates per render at most. */
  onProgress: (ratio: number) => void;
}

/** A finished render: where the output is and how it was made, or why it failed. */
export type RenderJobResult =
  | { ok: true; path: string; ext: string; size: number; hardwareDecode: boolean; hardwareEncode: boolean; fallback?: string }
  | Fail;

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Already gone.
  }
}

/** Render `job.request` from `job.input` into a temp file; resolves the output or why there is none, never throws. */
export async function runRenderJob(job: RenderJob): Promise<RenderJobResult> {
  const { bin, input, request, tempPath, signal } = job;
  let lastSent = -1;
  const sendProgress = (ratio: number) => {
    lastSent = ratio;
    job.onProgress(ratio);
  };
  // Captions get a directory of their own (script, font, fontconfig), which ffmpeg runs in.
  let captionJob: CaptionJob | null = null;
  let audioJob: NativeAudioJob | null = null;
  // The edit's chapters, as an FFMETADATA file the output takes them from.
  let chaptersPath: string | null = null;
  const temps: string[] = [];
  try {
    try {
      if (request.kind === "video" && request.captions && job.captionFontsDir) {
        captionJob = await prepareCaptionJob(tempPath(""), request.captions, job.captionFontsDir, request.keepRanges, request.options);
      }
      // Gain envelope and loudness measuring pass (lib/audio/exportJob.ts).
      if (request.kind === "audio" || request.options.withAudio) {
        audioJob = await prepareNativeAudio({
          bin,
          input,
          keepRanges: request.keepRanges,
          editedDuration: request.editedDuration,
          request: request.audio,
          tempPath,
          signal,
          measureShare: request.kind === "video" ? 0.03 : 0.1,
          onProgress: sendProgress,
        });
      }
      if (request.chapters && request.chapters.length > 0) {
        chaptersPath = tempPath(".ffmeta");
        temps.push(chaptersPath);
        await writeFile(chaptersPath, ffmetadata(request.chapters, request.editedDuration), "utf8");
      }
    } catch (err) {
      return err instanceof AudioJobError ? failFromRun(err.outcome) : ioFail(err);
    }
    const progressStart = audioJob?.progressStart ?? 0;

    let configs: Awaited<ReturnType<typeof renderConfigs>>;
    let graphPath: string;
    let out: string;
    try {
      configs = await renderConfigs(bin, job.probeVideo, request, captionJob?.files ?? null, audioJob?.graph ?? UNPROCESSED_AUDIO, {
        sourcePath: input,
        chaptersPath,
      });
      // Every config shares the filtergraph and the output; only decode/encode flags differ.
      out = tempPath(`.${configs[0].plan.ext}`);
      graphPath = tempPath(".txt");
      temps.push(graphPath);
      await writeFile(graphPath, configs[0].plan.filter, "utf8");
    } catch (err) {
      // A plan that can't be made (its probe, a source it can't read again) fails like a file that can't be
      // written: resolved, not thrown across the IPC, where it would reach the renderer as "Error invoking
      // remote method" and lose its kind.
      return ioFail(err);
    }
    const { ext } = configs[0].plan;
    const attempts: RunAttempt[] = configs.map((config) => ({
      label: configLabel(config),
      args: nativeExportArgs(input, graphPath, config.plan, out, { hardwareDecode: config.hardwareDecode }),
    }));
    const { outcome, used, fallbacks } = await runAttempts(bin, attempts, {
      signal,
      ...(captionJob ? { cwd: captionJob.cwd, env: captionJob.env } : {}),
      onProgress: (report) => {
        // Every config renders the same frames.
        const rendered = renderRatio(report, configs[0].plan.frames, request.editedDuration);
        if (rendered === null) return;
        const ratio = renderProgress(progressStart, rendered);
        // A few hundred updates per export is plenty for a progress bar.
        if (ratio - lastSent < 0.002 && ratio < 1) return;
        sendProgress(ratio);
      },
      // The software retry starts the bar over rather than freezing it.
      beforeRetry: async () => {
        await removeQuietly(out);
        sendProgress(progressStart);
      },
    });
    if (!outcome.ok) {
      await removeQuietly(out);
      return failFromRun(outcome);
    }
    try {
      const { size } = await stat(out);
      return {
        ok: true,
        path: out,
        ext,
        size,
        hardwareDecode: configs[used].hardwareDecode,
        hardwareEncode: configs[used].hardwareEncode,
        // Hardware that failed and was routed around: worth knowing about
        // (reported by the renderer), but the user got their file.
        ...(fallbacks.length > 0 ? { fallback: fallbacks.join("\n---\n") } : {}),
      };
    } catch (err) {
      await removeQuietly(out);
      return ioFail(err);
    }
  } finally {
    await captionJob?.dispose();
    await audioJob?.dispose();
    for (const path of temps) await removeQuietly(path);
  }
}
