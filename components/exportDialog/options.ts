import type {
  AudioExportFormat,
  VideoExportFormat,
  VideoExportResolution,
} from "@/lib/exportArgs";
import type { TimelineExportFormat } from "@/lib/serializeTimeline";
import type { TranscriptFormat } from "@/lib/serializeTranscript";

/** The Export dialog's format and option choices. */

/** Document formats that support an optional timestamps toggle. */
export const DOC_FORMATS = new Set<TranscriptFormat>(["txt", "md", "docx", "pdf"]);
/** Caption formats that support the short-cues toggle. */
export const SUBTITLE_FORMATS = new Set<TranscriptFormat>(["srt", "vtt"]);

export const VIDEO_FORMATS: { value: VideoExportFormat; label: string }[] = [
  { value: "mp4", label: "MP4" },
  { value: "webm", label: "WebM" },
];

export const VIDEO_RESOLUTIONS: { value: VideoExportResolution; label: string }[] = [
  { value: "original", label: "Original" },
  { value: "720", label: "720p" },
  { value: "1080", label: "1080p" },
  { value: "2160", label: "4K" },
];

export const AUDIO_FORMATS: { value: AudioExportFormat; label: string }[] = [
  { value: "m4a", label: "M4A" },
  { value: "mp3", label: "MP3" },
  { value: "wav", label: "WAV" },
];

/** Transcript + subtitle formats in one list (timestamps optional on docs). */
export const TEXT_FORMATS: { value: TranscriptFormat; label: string }[] = [
  { value: "txt", label: "TXT" },
  { value: "md", label: "MD" },
  { value: "docx", label: "DOCX" },
  { value: "pdf", label: "PDF" },
  { value: "srt", label: "SRT" },
  { value: "vtt", label: "VTT" },
  { value: "json", label: "JSON" },
];

export const TIMELINE_HELP_KEY: Record<
  TimelineExportFormat,
  | "export.timelineHelpResolve"
  | "export.timelineHelpPremiere"
  | "export.timelineHelpFcpx"
  | "export.timelineHelpAaf"
  | "export.timelineHelpReaper"
  | "export.timelineHelpSamplitude"
  | "export.timelineHelpBlender"
> = {
  resolve: "export.timelineHelpResolve",
  premiere: "export.timelineHelpPremiere",
  fcpx: "export.timelineHelpFcpx",
  aaf: "export.timelineHelpAaf",
  reaper: "export.timelineHelpReaper",
  samplitude: "export.timelineHelpSamplitude",
  blender: "export.timelineHelpBlender",
};

/** What each timeline format carries of the edit: speed, pauses, markers (lib/serializeTimeline.ts). */
export const TIMELINE_CARRIES_KEY: Record<
  TimelineExportFormat,
  | "export.carriesResolve"
  | "export.carriesPremiere"
  | "export.carriesFcpx"
  | "export.carriesAaf"
  | "export.carriesReaper"
  | "export.carriesSamplitude"
  | "export.carriesBlender"
> = {
  resolve: "export.carriesResolve",
  premiere: "export.carriesPremiere",
  fcpx: "export.carriesFcpx",
  aaf: "export.carriesAaf",
  reaper: "export.carriesReaper",
  samplitude: "export.carriesSamplitude",
  blender: "export.carriesBlender",
};
