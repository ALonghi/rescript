/**
 * The ways the desktop app can render an export, fastest first: on a Mac,
 * VideoToolbox (hardware decode for HEVC/ProRes sources, hardware H.264
 * encode for MP4) with the plain software command as its fallback; everywhere
 * else just the software command. electron/media.ts runs them in order with
 * `runAttempts`.
 */
import {
  buildAudioExport,
  buildVideoExport,
  VIDEOTOOLBOX_QUALITY,
  type CaptionFiles,
  type ExportPlan,
  type ExportSources,
} from "../lib/exportArgs";
import { type ExportRequest } from "../lib/exportRequest";
import type { AudioGraph } from "../lib/audio/exportGraph";
import { probeHardwareEncoder, wantsHardwareDecode, type VideoStreamInfo } from "./ffmpegRunner";

export interface RenderConfig {
  plan: ExportPlan;
  hardwareDecode: boolean;
  hardwareEncode: boolean;
}

let hardwareEncoder: Promise<boolean> | null = null;

/**
 * Hardware decode / encode (VideoToolbox) are macOS-only for now: the Windows
 * build has NVENC/QSV/AMF encoders, but nothing has measured or verified them
 * on real GPUs yet, and the Linux build has none. `RESCRIPT_MEDIA_HW=0` turns
 * them off for support and A/B checks.
 */
function hardwareAllowed(): boolean {
  return process.platform === "darwin" && process.env.RESCRIPT_MEDIA_HW !== "0";
}

function hardwareEncoderAvailable(bin: string): Promise<boolean> {
  hardwareEncoder ??= probeHardwareEncoder(bin, VIDEOTOOLBOX_QUALITY);
  return hardwareEncoder;
}

/**
 * The configs to try for `request`. `probeVideo` describes the source's video
 * stream (cached by the caller per media file); it's only asked on a Mac.
 * Every config shares the filtergraph; only decode/encode flags differ.
 */
export async function renderConfigs(
  bin: string,
  probeVideo: () => Promise<VideoStreamInfo | null>,
  request: ExportRequest,
  captions: CaptionFiles | null,
  audio: AudioGraph,
  sources: ExportSources
): Promise<RenderConfig[]> {
  if (request.kind === "audio") {
    const plan = buildAudioExport(request.keepRanges, request.options, audio, sources);
    return [{ plan, hardwareDecode: false, hardwareEncode: false }];
  }
  const software: RenderConfig = {
    plan: buildVideoExport(request.keepRanges, request.options, { x264Preset: "veryfast" }, captions, audio, sources),
    hardwareDecode: false,
    hardwareEncode: false,
  };
  if (!hardwareAllowed()) return [software];
  const hardwareDecode = wantsHardwareDecode(await probeVideo());
  const hardwareEncode =
    request.options.format === "mp4" && (await hardwareEncoderAvailable(bin));
  if (!hardwareDecode && !hardwareEncode) return [software];
  const fast: RenderConfig = {
    plan: hardwareEncode
      ? buildVideoExport(
          request.keepRanges,
          request.options,
          { h264Encoder: "h264_videotoolbox" },
          captions,
          audio,
          sources
        )
      : software.plan,
    hardwareDecode,
    hardwareEncode,
  };
  return [fast, software];
}

/** Short name of a config for the fallback report, e.g. "hw-decode+hw-encode". */
export function configLabel({ hardwareDecode, hardwareEncode }: RenderConfig): string {
  return (
    [hardwareDecode && "hw-decode", hardwareEncode && "hw-encode"]
      .filter(Boolean)
      .join("+") || "software"
  );
}
