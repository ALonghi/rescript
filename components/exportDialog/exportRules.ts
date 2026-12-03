/**
 * The Export dialog's decisions, as plain functions (see "ExportDialog" in
 * docs/file-length-split-plan.md): which tab a project can show, what the
 * rendered file is called, and which view a render shows.
 */
import type { AudioExportFormat, VideoExportFormat } from "@/lib/exportArgs";

export type ExportTab = "video" | "audio" | "transcript" | "timeline";

/** What the open project has, as far as the tabs care. */
export interface ExportProject {
  isAudioProject: boolean;
  hasAudioTrack: boolean;
  hasWords: boolean;
}

/**
 * The tab to show for the one last picked: itself when the project has what
 * it exports, else the nearest one that works (an audio project has no
 * video; a file without sound has no audio; no words, no transcript).
 */
export function resolveExportTab(requested: ExportTab, p: ExportProject): ExportTab {
  if (requested === "video" && p.isAudioProject) return "audio";
  if (requested === "audio" && !p.hasAudioTrack) return p.isAudioProject ? "timeline" : "video";
  if (requested === "transcript" && !p.hasWords) {
    if (!p.isAudioProject) return "video";
    return p.hasAudioTrack ? "audio" : "timeline";
  }
  return requested;
}

/** "talk.mov" → "talk": the stem exports are named after ("edited" without a file). */
export function exportBaseName(sourceName: string | null | undefined): string {
  return sourceName ? sourceName.replace(/\.[^.]+$/, "") : "edited";
}

/** The rendered media's file name: "talk.edited.mp4", "talk.edited.m4a". */
export function mediaExportFileName(
  baseName: string,
  tab: ExportTab,
  formats: { video: VideoExportFormat; audio: AudioExportFormat }
): string {
  const ext = tab === "audio" ? formats.audio : formats.video === "webm" ? "webm" : "mp4";
  return `${baseName}.edited.${ext}`;
}

/** What a media export shows: its options, the render's progress, or the rendered file's actions. */
export type ExportView = "options" | "rendering" | "result";

/**
 * The view on screen, for focus to follow: a new view starts with focus on
 * its main control (the rendered file's download), or on the dialog.
 */
export function exportView(p: { exporting: boolean; hasResult: boolean }): ExportView {
  if (p.exporting) return "rendering";
  return p.hasResult ? "result" : "options";
}
