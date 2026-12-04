"use client";

/**
 * One entry point for media work, whichever engine runs it.
 *
 * The desktop app renders with native ffmpeg (lib/nativeMedia.ts): no wasm
 * heap ceiling, input read straight off disk, output written to a file. The
 * web build — and a desktop install whose bundled binary won't start — uses
 * ffmpeg.wasm (lib/ffmpeg.ts). Only "the binary can't run" falls back; a job
 * native ffmpeg rejected would fail in wasm too, just slower.
 */
import { previewRenderSettled } from "./audio/previewRender";
import { reportError } from "./sentry";
import * as wasm from "./ffmpeg";
import type { AudioExportFormat, VideoExportFormat, VideoExportResolution } from "./exportArgs";
import type { ExportRequest } from "./exportRequest";
import type { HeldRange } from "./exportArgs";
import type { CaptionBurnIn } from "./captionAss";
import type { AudioRequest } from "./audio/exportGraph";
import type { Chapter } from "./chapters";
import { pictureEndFor, videoFrameRateFor } from "./media";
import {
  disableNativeMedia,
  nativeExtractAudio,
  nativeMediaAvailable,
  nativeRenderExport,
  nativeUnavailableReason,
  NativeUnavailableError,
  type NativeExport,
  type StagingListener,
} from "./nativeMedia";

export type MediaEngine = "native" | "wasm";

export type MediaExportResult =
  | { engine: "wasm"; blob: Blob }
  | ({ engine: "native" } & NativeExport);

/** What an export renders, beyond its format. */
export type MediaExportOptions = (
  | {
      kind: "video";
      withAudio: boolean;
      format: VideoExportFormat;
      resolution: VideoExportResolution;
      /**
       * The source's duration in seconds, its sound's. No frame past its
       * picture's last is shown (lib/frameGrid.ts): where that ends was read
       * with its audio (lib/pictureEnd.ts), and both engines are given it.
       */
      duration: number;
      /** Captions to burn in (`captionBurnIn` in lib/captionTrack.ts); null for none. */
      captions?: CaptionBurnIn | null;
    }
  | { kind: "audio"; format: AudioExportFormat }
) & {
  /** Leveling, selection volume, loudness target (`exportAudioRequest` in lib/audio/derived.ts). */
  audio?: AudioRequest;
  /** Chapters to write into the file (lib/chapters.ts), in order; none when absent or empty. */
  chapters?: Chapter[];
};

let reportedProbe = false;

/** Which engine the next job will use. */
export async function activeMediaEngine(): Promise<MediaEngine> {
  if (await nativeMediaAvailable()) return "native";
  // A desktop build whose binary didn't pass the probe is worth knowing about
  // (once): it means every desktop export there is back on the wasm heap.
  const reason = nativeUnavailableReason();
  if (reason && !reportedProbe) {
    reportedProbe = true;
    reportError(new NativeUnavailableError(reason), "native-media-fallback");
  }
  return "wasm";
}

function fallBack(err: NativeUnavailableError): void {
  disableNativeMedia(err.detail);
  reportedProbe = true;
  reportError(err, "native-media-fallback");
}

/**
 * Mono 16 kHz float PCM of `file`'s audio track, or null when it has none.
 * `onStaging` brackets the copy the native engine makes first when the media
 * has no file on disk (a restored project whose original moved).
 */
export async function extractAudio(
  file: File,
  onStaging?: StagingListener
): Promise<Float32Array | null> {
  if ((await activeMediaEngine()) === "native") {
    try {
      return await nativeExtractAudio(file, onStaging);
    } catch (err) {
      if (!(err instanceof NativeUnavailableError)) throw err;
      fallBack(err);
    }
  }
  return wasm.extractAudio(file);
}

/** Render the edit: keep only `keepRanges` of `file`, re-encoded as `options`. */
export async function exportMedia(
  file: File,
  keepRanges: HeldRange[],
  editedDuration: number,
  onProgress: (ratio: number) => void,
  options: MediaExportOptions
): Promise<MediaExportResult> {
  // Read while extracting the audio; both engines keep the frame rate in the output, and show no frame past
  // the picture's end (which can come before the sound's: lib/pictureEnd.ts).
  const frameRate = options.kind === "video" ? videoFrameRateFor(file) : null;
  const pictureEnd = options.kind === "video" ? pictureEndFor(file) : null;
  if ((await activeMediaEngine()) === "native") {
    const request: ExportRequest =
      options.kind === "video"
        ? {
            kind: "video",
            keepRanges,
            editedDuration,
            options: {
              withAudio: options.withAudio,
              format: options.format,
              resolution: options.resolution,
              frameRate,
              duration: options.duration,
              pictureEnd,
            },
            ...(options.captions ? { captions: options.captions } : {}),
            ...(options.audio ? { audio: options.audio } : {}),
            ...(options.chapters?.length ? { chapters: options.chapters } : {}),
          }
        : {
            kind: "audio",
            keepRanges,
            editedDuration,
            options: { format: options.format },
            ...(options.audio ? { audio: options.audio } : {}),
            ...(options.chapters?.length ? { chapters: options.chapters } : {}),
          };
    try {
      return { engine: "native", ...(await nativeRenderExport(file, request, onProgress)) };
    } catch (err) {
      if (!(err instanceof NativeUnavailableError)) throw err;
      fallBack(err);
      onProgress(0);
    }
  }
  // A clean-up preview render may still hold the wasm engine (lib/audio/previewRender.ts).
  await previewRenderSettled();
  const blob =
    options.kind === "audio"
      ? await wasm.exportAudio(
          file,
          keepRanges,
          editedDuration,
          onProgress,
          { format: options.format },
          options.audio,
          options.chapters
        )
      : await wasm.exportVideo(
          file,
          keepRanges,
          editedDuration,
          onProgress,
          {
            withAudio: options.withAudio,
            format: options.format,
            resolution: options.resolution,
            frameRate,
            duration: options.duration,
            pictureEnd,
          },
          options.captions ?? null,
          options.audio,
          options.chapters
        );
  return { engine: "wasm", blob };
}
