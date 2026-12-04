/**
 * The Export dialog's decisions (components/exportDialog/exportRules.ts):
 * which tab an audio-only, silent or wordless project falls back to, how the
 * rendered file is named, which exports write the chapters, and which view
 * focus follows.
 * Run: bun tests/export-rules-test.ts
 */
import {
  exportBaseName,
  exportView,
  mediaExportFileName,
  resolveExportTab,
  writesChapters,
  type ExportProject,
  type ExportTab,
} from "../components/exportDialog/exportRules";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const video: ExportProject = { isAudioProject: false, hasAudioTrack: true, hasWords: true };
const tabs: ExportTab[] = ["video", "audio", "transcript", "timeline"];
for (const tab of tabs) assert(resolveExportTab(tab, video) === tab, `a full video project keeps ${tab}`);

const audio: ExportProject = { isAudioProject: true, hasAudioTrack: true, hasWords: true };
assert(resolveExportTab("video", audio) === "audio", "audio project: no video tab");
assert(resolveExportTab("audio", audio) === "audio", "audio project: audio");

const silentVideo: ExportProject = { isAudioProject: false, hasAudioTrack: false, hasWords: false };
assert(resolveExportTab("audio", silentVideo) === "video", "no sound: back to video");
assert(resolveExportTab("transcript", silentVideo) === "video", "no words: back to video");

// Chapters need markers; without them, the media tab the project has.
assert(resolveExportTab("chapters", { ...video, hasChapters: true }) === "chapters", "markers: chapters");
assert(resolveExportTab("chapters", video) === "video", "no markers: video");
assert(resolveExportTab("chapters", audio) === "audio", "no markers, audio project: audio");

const silentAudio: ExportProject = { isAudioProject: true, hasAudioTrack: false, hasWords: false };
assert(resolveExportTab("audio", silentAudio) === "timeline", "audio project without sound: timeline");
assert(resolveExportTab("transcript", silentAudio) === "timeline", "no words, no sound: timeline");
assert(resolveExportTab("video", silentAudio) === "audio", "audio project asks for video: audio");

const wordlessAudio: ExportProject = { isAudioProject: true, hasAudioTrack: true, hasWords: false };
assert(resolveExportTab("transcript", wordlessAudio) === "audio", "no words in an audio project: audio");

assert(exportBaseName("talk.final.mov") === "talk.final", "only the last extension goes");
assert(exportBaseName("README") === "README", "no extension");
assert(exportBaseName(null) === "edited" && exportBaseName(undefined) === "edited", "no file");

const formats = { video: "mp4", audio: "m4a" } as const;
assert(mediaExportFileName("talk", "video", formats) === "talk.edited.mp4", "video file");
assert(mediaExportFileName("talk", "video", { ...formats, video: "webm" }) === "talk.edited.webm", "webm");
assert(mediaExportFileName("talk", "audio", { ...formats, audio: "wav" }) === "talk.edited.wav", "audio file");

// The Chapters count shows only where the markers go: rendered media (not WAV), and timeline formats with markers.
const chaptersOn = (tab: ExportTab, audio: "m4a" | "wav", timeline: Parameters<typeof writesChapters>[1]["timeline"]) =>
  writesChapters(tab, { audio, timeline });
assert(chaptersOn("video", "wav", "aaf"), "video: chapters");
assert(chaptersOn("audio", "m4a", "aaf") && !chaptersOn("audio", "wav", "resolve"), "audio: not in WAV");
for (const f of ["resolve", "premiere", "fcpx", "reaper", "blender"] as const) assert(chaptersOn("timeline", "m4a", f), `${f}: markers`);
for (const f of ["aaf", "samplitude"] as const) assert(!chaptersOn("timeline", "m4a", f), `${f}: no markers`);
assert(!chaptersOn("transcript", "m4a", "resolve") && !chaptersOn("chapters", "m4a", "resolve"), "no media: no count");

assert(exportView({ exporting: false, hasResult: false }) === "options", "nothing rendered yet: the options");
assert(exportView({ exporting: true, hasResult: false }) === "rendering", "rendering: its progress");
assert(exportView({ exporting: true, hasResult: true }) === "rendering", "re-rendering over a result: its progress");
assert(exportView({ exporting: false, hasResult: true }) === "result", "rendered: the file's actions");

console.log("ALL EXPORT RULES TESTS PASSED");
