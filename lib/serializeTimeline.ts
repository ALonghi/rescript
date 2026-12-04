/**
 * Build NLE / DAW timeline interchange files from the edit: its ranges in
 * play order (a section duplicated or moved is a clip referencing its source
 * range, wherever it plays), each at its speed, with pauses as gaps.
 *
 * XML / FCPXML go through @chatoctopus/timeline writers (imported from dist
 * subpaths to avoid pulling the Node-only ffprobe helper into the browser
 * bundle), given each clip's source range in source time; then every clip
 * and gap is put where it plays, with the speed and markers those writers
 * don't write (lib/interchange/nleExtras.ts). AAF and Blender `.blend` are
 * produced by patching vendored scaffolds. Reaper `.rpp` and Samplitude
 * `.edl` are written as plain text.
 *
 * What each format carries:
 * - FCPXML: speed as a `timeMap`, pauses as gaps, markers as chapter markers.
 * - Premiere / Resolve XML: speed as the Time Remap effect, pauses as gaps,
 *   markers on the sequence.
 * - Reaper: speed as the item's play rate (pitch kept), pauses as gaps,
 *   markers as project markers.
 * - AAF (Pro Tools): pauses as Filler. No speed: a clip keeps its place and
 *   length, its source playing at 1× (time-stretch it there); where a slowed
 *   clip's source runs out before its place does, the rest is Filler.
 * - Samplitude EDL, Blender: no speed either, as AAF. Blender holds the frame
 *   through a pause, and where a slowed clip's source runs out before its
 *   place does (lib/blend/writeBlend.ts); Samplitude leaves a gap.
 */

import { writeFCPXML } from "../node_modules/@chatoctopus/timeline/dist/fcpxml/writer.js";
import { writeXMEML } from "../node_modules/@chatoctopus/timeline/dist/xmeml/writer.js";
import {
  FRAME_RATES,
  rational,
  ZERO,
} from "../node_modules/@chatoctopus/timeline/dist/time.js";
import type { Timeline } from "@chatoctopus/timeline";
import {
  writeAafComposition,
  type AafFrameRate,
  type AafItem,
} from "@/lib/aaf/patchAaf";
import { writeBlendProject } from "@/lib/blend/writeBlend";
import type { FrameRate, HeldRange } from "@/lib/exportArgs";
import {
  addFcpxmlExtras,
  addXmemlExtras,
  frameSpine,
  mediaFrames,
  spineOf,
  type FrameItem,
  type NleMarker,
} from "@/lib/interchange/nleExtras";
import { gridLengths } from "@/lib/interchange/recordGrid";

export type TimelineExportFormat =
  | "resolve"
  | "premiere"
  | "fcpx"
  | "aaf"
  | "reaper"
  | "samplitude"
  | "blender";

export type TimelineFrameRate = AafFrameRate;

export const TIMELINE_FRAME_RATES: {
  value: TimelineFrameRate;
  label: string;
}[] = [
  { value: "23.976", label: "23.976" },
  { value: "24", label: "24" },
  { value: "25", label: "25" },
  { value: "29.97", label: "29.97" },
  { value: "30", label: "30" },
  { value: "50", label: "50" },
  { value: "59.94", label: "59.94" },
  { value: "60", label: "60" },
];

export const TIMELINE_FORMATS: {
  value: TimelineExportFormat;
  label: string;
  ext: string;
  /** Formats that need an NLE frame-rate picker (XML / FCPXML / AAF). */
  needsFrameRate: boolean;
}[] = [
  { value: "resolve", label: "Resolve", ext: "xml", needsFrameRate: true },
  { value: "premiere", label: "Premiere", ext: "xml", needsFrameRate: true },
  { value: "fcpx", label: "Final Cut", ext: "fcpxml", needsFrameRate: true },
  { value: "aaf", label: "Pro Tools", ext: "aaf", needsFrameRate: true },
  { value: "reaper", label: "Reaper", ext: "rpp", needsFrameRate: false },
  {
    value: "samplitude",
    label: "Samplitude",
    ext: "edl",
    needsFrameRate: false,
  },
  // Uses the source's own frame rate; the dialog asks only if it's unknown.
  { value: "blender", label: "Blender", ext: "blend", needsFrameRate: false },
];

export interface TimelineExportOptions {
  /**
   * The ranges in play order, at their speed, with the pauses held around
   * them (lib/sequence.ts `exportRanges`). A pause is a gap in every format
   * but Blender (which holds the frame through it) and AAF (Filler).
   */
  keepRanges: HeldRange[];
  /** Markers, on the edited timeline, in order (formats that have them). */
  markers?: NleMarker[];
  duration: number;
  mediaFileName: string;
  projectName?: string;
  frameRate: TimelineFrameRate;
  /** false for audio-only projects */
  withVideo: boolean;
  withAudio: boolean;
  width?: number;
  height?: number;
  audioRate?: number;
  /** The source video's own frame rate, when known (Blender needs the real one). */
  sourceFrameRate?: FrameRate | null;
}

function frameRateRational(frameRate: TimelineFrameRate) {
  return FRAME_RATES[frameRate] ?? FRAME_RATES["30"];
}

/** The edit's clips and gaps on the frame grid of `options.frameRate` (lib/interchange/nleExtras.ts). */
function spineFor(options: TimelineExportOptions): FrameItem[] {
  return frameSpine(options.keepRanges, frameRateRational(options.frameRate), options.duration);
}

/** file:// URL that NLEs can attempt to resolve; users usually relink by name. */
export function mediaFileUrl(fileName: string, forResolve = false): string {
  const encoded = fileName
    .split("/")
    .map((p) => encodeURIComponent(p))
    .join("/");
  return forResolve
    ? `file://localhost/${encoded}`
    : `file:///${encoded}`;
}

/**
 * The edit as @chatoctopus/timeline's model has it: each clip with its source
 * range in source time, each gap its length. That model has no speed — a
 * clip's source length is also its length on the timeline — so where a
 * retimed clip plays, and everything after it, is put right in the written
 * file (lib/interchange/nleExtras.ts).
 */
export function buildNleTimeline(options: TimelineExportOptions): Timeline {
  return timelineOf(options, spineFor(options));
}

function timelineOf(options: TimelineExportOptions, spine: readonly FrameItem[]): Timeline {
  const {
    keepRanges,
    duration,
    mediaFileName,
    projectName,
    frameRate,
    withVideo,
    withAudio,
    width = 1920,
    height = 1080,
    audioRate = 48000,
  } = options;

  if (keepRanges.length === 0) {
    throw new Error("Everything has been deleted — nothing to export.");
  }

  const fr = frameRateRational(frameRate);
  const onFrames = (frames: number) => rational(frames * fr.den, fr.num);
  const available = { startTime: ZERO, duration: onFrames(mediaFrames(duration, fr)) };

  const makeClip = (clip: Extract<FrameItem, { kind: "clip" }>, index: number, kind: "video" | "audio") => ({
    kind: "clip" as const,
    name: `${mediaFileName} ${index + 1}`,
    mediaReference: {
      type: "external" as const,
      name: mediaFileName,
      targetUrl: mediaFileUrl(mediaFileName, false),
      mediaKind: kind === "video" ? ("video" as const) : ("audio" as const),
      availableRange: available,
      streamInfo: {
        hasVideo: withVideo,
        hasAudio: withAudio,
        width,
        height,
        frameRate: fr,
        audioRate,
        audioChannels: withAudio ? 2 : 0,
      },
    },
    sourceRange: { startTime: onFrames(clip.sourceIn), duration: onFrames(clip.sourceFrames) },
  });

  const items = (kind: "video" | "audio") => {
    let clip = 0;
    return spine.map((item) =>
      item.kind === "clip"
        ? makeClip(item, clip++, kind)
        : { kind: "gap" as const, sourceRange: { startTime: ZERO, duration: onFrames(item.frames) } }
    );
  };
  const tracks: Timeline["tracks"] = [];
  if (withVideo) tracks.push({ kind: "video", name: "V1", items: items("video") });
  if (withAudio) tracks.push({ kind: "audio", name: "A1", items: items("audio") });
  if (tracks.length === 0) {
    throw new Error("Nothing to put on the timeline.");
  }

  return {
    name: projectName || mediaFileName.replace(/\.[^.]+$/, "") || "Rescript Edit",
    format: {
      width,
      height,
      frameRate: fr,
      audioRate,
      audioChannels: withAudio ? 2 : 0,
      audioLayout: "stereo",
      colorSpace: "1-1-1 (Rec. 709)",
    },
    tracks,
  };
}

/** Seconds a range takes on the timeline: its source length over its speed. */
function timelineLength(range: HeldRange): number {
  return (range.end - range.start) / (range.rate ?? 1);
}

/** The ranges with no speed: each keeps its place and length, its source at 1× (formats without retime). */
function atNormalSpeed(ranges: readonly HeldRange[]): HeldRange[] {
  return ranges.map((r) => {
    const { rate, ...rest } = r;
    return rate === undefined ? r : { ...rest, end: r.start + timelineLength(r) };
  });
}

export function timelineExtension(format: TimelineExportFormat): string {
  return TIMELINE_FORMATS.find((f) => f.value === format)?.ext ?? format;
}

/**
 * Drop `modDate` from the exported project.
 *
 * Final Cut Pro rejects the entire document with "DTD validation failed" when
 * it cannot parse this attribute. The upstream writer stamps an IANA zone name
 * (`2026-08-29 12:37:45 America/Los_Angeles`) where FCP wants a numeric UTC
 * offset (`-0700`), and FCP 10.6.x additionally only accepts the clock format
 * matching the user's system 12/24-hour setting. modDate is optional and we
 * have nothing meaningful to put in it, so the safe answer is to omit it.
 *
 * Attribute values are XML-escaped by the writer, so `"` and `>` cannot appear
 * inside one — matching up to the tag's `>` is safe even for odd file names.
 */
export function stripFcpxmlModDate(xml: string): string {
  return xml.replace(/(<project\b[^>]*?)\s+modDate="[^"]*"/g, "$1");
}

export type TimelineXmlFormat = "resolve" | "premiere" | "fcpx";

export function serializeTimelineXml(
  options: TimelineExportOptions,
  format: TimelineXmlFormat
): string {
  const spine = spineFor(options);
  const timeline = timelineOf(options, spine);
  const fps = frameRateRational(options.frameRate);
  const markers = options.markers ?? [];
  if (format === "resolve") {
    for (const track of timeline.tracks) {
      for (const item of track.items) {
        if (item.kind !== "clip") continue;
        const ref = item.mediaReference;
        if (ref.type === "external") {
          ref.targetUrl = mediaFileUrl(ref.name || options.mediaFileName, true);
        }
      }
    }
    return addXmemlExtras(writeXMEML(timeline), spine, markers, fps);
  }
  if (format === "premiere") return addXmemlExtras(writeXMEML(timeline), spine, markers, fps);

  // A single FCP asset-clip carries both the video and the audio of its asset.
  // Our parallel V1/A1 tracks are the same media over the same ranges, so
  // keeping both makes the writer attach A1 as connected clips in lane 1 —
  // FCP imports that as a duplicate video overlay with doubled audio.
  if (timeline.tracks.length > 1) {
    timeline.tracks = timeline.tracks.filter((t) => t.kind === "video");
  }
  return addFcpxmlExtras(stripFcpxmlModDate(writeFCPXML(timeline)), spine, markers, fps, options.duration);
}

/**
 * A string as one RPP token, quoted the way REAPER writes it (WDL's
 * `makeEscapedConfigString`). RPP has no escapes: a quoted token runs to the
 * next of its own quote, and a backslash is just a backslash. So it takes
 * `"`, or `'` when it holds a `"`, or a backtick when it holds both; holding
 * all three, it's backticked with its own backticks made `'`. A line break
 * would end the line, so it's a space.
 */
function rppString(value: string): string {
  const text = value.replace(/[\r\n]+/g, " ");
  const quote = ['"', "'", "`"].find((q) => !text.includes(q));
  return quote ? `${quote}${text}${quote}` : `\`${text.replace(/`/g, "'")}\``;
}

function makeGuid(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}}`.toUpperCase();
}

function reaperSourceKind(fileName: string, withVideo: boolean): string {
  if (withVideo) return "VIDEO";
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (ext === "mp3") return "MP3";
  if (ext === "flac") return "FLAC";
  if (ext === "ogg" || ext === "oga") return "VORBIS";
  return "WAVE";
}

/**
 * Build a minimal Reaper project (.rpp) with one track of keep-range items.
 * Media is referenced by filename so the user can relink / place the project
 * next to the source file.
 */
export function serializeReaperRpp(options: TimelineExportOptions): string {
  const { keepRanges, mediaFileName, projectName, withVideo, audioRate = 48000 } =
    options;
  if (keepRanges.length === 0) {
    throw new Error("Everything has been deleted — nothing to export.");
  }

  const name = projectName || mediaFileName.replace(/\.[^.]+$/, "") || "Rescript Edit";
  const sourceKind = reaperSourceKind(mediaFileName, withVideo);
  const trackGuid = makeGuid();
  const lines: string[] = [
    `<REAPER_PROJECT 0.1 "7.0" 0`,
    `  RIPPLE 0`,
    `  AUTOXFADE 1`,
    `  SAMPLERATE ${Math.round(audioRate)} 0 0`,
    `  <NOTES 0 0`,
    `  >`,
    `  <TRACK ${trackGuid}`,
    `    NAME ${rppString(name)}`,
    `    PEAKCOL 16576`,
    `    BEAT -1`,
    `    AUTOMODE 0`,
    `    VOLPAN 1 0 -1 -1 1`,
    `    MUTESOLO 0 0 0`,
    `    IPHASE 0`,
    `    ISBUS 0 0`,
    `    BUSCOMP 0 0 0 0 0`,
    `    SHOWINMIX 1 0.6667 0.5 1 0.5 0 0 0`,
    `    FREEMODE 0`,
    `    SEL 0`,
    `    REC 0 0 0 0 0 0 0 0`,
    `    TRACKHEIGHT 0 0 0 0 0 0 0`,
    `    INQ 0 0 0 0.5 100 0 0 100`,
    `    NCHAN 2`,
    `    FX 1`,
    `    TRACKID ${trackGuid}`,
    `    PERF 0`,
    `    MIDIOUT -1`,
    `    MAINSEND 1 0`,
  ];

  // Project markers, ahead of the track.
  (options.markers ?? []).forEach((m, i) => {
    lines.splice(6 + i, 0, `  MARKER ${i + 1} ${m.start} ${rppString(m.name)} 0 0 1`);
  });
  let timelinePos = 0;
  keepRanges.forEach((range, index) => {
    timelinePos += range.holdBefore?.seconds ?? 0;
    const rate = range.rate ?? 1;
    const length = Math.max(timelineLength(range), 1 / 120);
    const itemGuid = makeGuid();
    const itemName = `${mediaFileName} ${index + 1}`;
    lines.push(
      `    <ITEM`,
      `      POSITION ${timelinePos}`,
      `      SNAPOFFS 0`,
      `      LENGTH ${length}`,
      `      LOOP 0`,
      `      ALLTAKES 0`,
      `      FADEIN 1 0 0 1 0 0 0`,
      `      FADEOUT 1 0 0 1 0 0 0`,
      `      MUTE 0 0`,
      `      SEL 0`,
      `      IGUID ${itemGuid}`,
      `      IID ${index + 1}`,
      `      NAME ${rppString(itemName)}`,
      `      VOLPAN 1 0 1 -1`,
      `      SOFFS ${range.start}`,
      `      PLAYRATE ${rate} 1 0 -1 0 0.0025`,
      `      CHANMODE 0`,
      `      GUID ${itemGuid}`,
      `      <SOURCE ${sourceKind}`,
      `        FILE ${rppString(mediaFileName)}`,
      `      >`,
      `    >`
    );
    timelinePos += length + (range.holdAfter?.seconds ?? 0);
  });

  lines.push(`  >`, `>`);
  return lines.join("\n") + "\n";
}

function padSample(n: number, width = 12): string {
  return String(Math.max(0, Math.round(n))).padStart(width, " ");
}

/**
 * Build a Samplitude EDL (v1.5) cut list.
 * Reaper can open these directly (File → Open project); times are in samples.
 */
export function serializeSamplitudeEdl(options: TimelineExportOptions): string {
  const { mediaFileName, projectName, audioRate = 48000 } = options;
  const keepRanges = atNormalSpeed(options.keepRanges);
  if (keepRanges.length === 0) {
    throw new Error("Everything has been deleted — nothing to export.");
  }

  const rate = Math.round(audioRate);
  const mediaSamples = Math.max(1, Math.round(options.duration * rate));
  const title =
    projectName || mediaFileName.replace(/\.[^.]+$/, "") || "Rescript Edit";
  const lines: string[] = [
    `Samplitude EDL File Format Version 1.5`,
    `Title: "${title.replace(/"/g, "'")}"`,
    `Sample Rate: ${rate}`,
    `Output Channels: 2`,
    ``,
    `Source Table Entries: 1`,
    `      1 "${mediaFileName.replace(/"/g, "'")}"`,
    ``,
    `Track 1: "Media" Solo: 0 Mute: 0`,
    `#Source Track Play-In      Play-Out     Record-In    Record-Out   Vol(dB)  MT LK FadeIn       %     CurveType                          FadeOut      %     CurveType                          Name`,
    `#------ ----- ------------ ------------ ------------ ------------ -------- -- -- ------------ ----- ---------------------------------- ------------ ----- ---------------------------------- -----`,
  ];

  // Clips and gaps where they play, on the sample grid (lib/interchange/recordGrid.ts).
  const spine = spineOf(keepRanges);
  const samples = gridLengths(
    spine.map((item) => ({ seconds: item.length, min: item.kind === "clip" ? 1 : 0 })),
    rate
  );
  let playIn = 0;
  let clipIndex = 0;
  spine.forEach((item, i) => {
    if (item.kind === "gap") {
      playIn += samples[i];
      return;
    }
    const { range } = item;
    const index = clipIndex++;
    const lengthSamples = samples[i];
    // Its source from its start at 1× (`range.end`, at its timeline length), never past the media's
    // last sample: where only rounding reaches past it, the clip starts that much earlier; where a
    // slowed clip's source runs out before its place does, the clip stops there and the rest is a gap.
    const first = Math.round(range.start * rate);
    const inside = range.end <= options.duration + 1e-6;
    const recordIn = Math.max(0, Math.min(first, inside ? mediaSamples - lengthSamples : mediaSamples - 1));
    const recordOut = Math.min(recordIn + lengthSamples, mediaSamples);
    const playOut = playIn + (recordOut - recordIn);
    const clipName = `${mediaFileName} ${index + 1}`.replace(/"/g, "'");
    lines.push(
      [
        padSample(1, 7),
        padSample(1, 5),
        padSample(playIn),
        padSample(playOut),
        padSample(recordIn),
        padSample(recordOut),
        "     0.0  0  0            0     0                         \"*default\"            0     0                         \"*default\"",
        `"${clipName}"`,
      ].join(" ")
    );
    playIn += lengthSamples;
  });

  return lines.join("\n") + "\n";
}

export async function serializeTimelineAaf(
  options: TimelineExportOptions
): Promise<Blob> {
  return writeAafComposition({
    items: aafItems(options.keepRanges, options.duration, options.frameRate),
    duration: options.duration,
    mediaFileName: options.mediaFileName,
    frameRate: options.frameRate,
    withVideo: options.withVideo,
    withAudio: options.withAudio,
  });
}

/**
 * What an AAF composition plays, in order, in frames of `frameRate`: each
 * range as a clip where the render plays it (lib/frameGrid.ts), from the
 * source frame the render starts it on, and each pause as Filler, as long as
 * the render holds it. AAF carries no speed here: a clip keeps its place and
 * length, its source at 1× from there, and where a slowed clip's source runs
 * out before its place does, the rest of its place is Filler (one with the
 * pause after it, if there is one).
 */
export function aafItems(ranges: readonly HeldRange[], mediaSeconds: number, frameRate: TimelineFrameRate): AafItem[] {
  const fps = frameRateRational(frameRate);
  const media = mediaFrames(mediaSeconds, fps);
  const out: AafItem[] = [];
  const filler = (length: number) => {
    if (length <= 0) return;
    const last = out[out.length - 1];
    if (last?.kind === "filler") last.length += length;
    else out.push({ kind: "filler", length });
  };
  for (const item of frameSpine(ranges, fps, mediaSeconds)) {
    if (item.kind === "gap") {
      filler(item.frames);
      continue;
    }
    const played = Math.min(item.frames, media - item.sourceIn);
    out.push({ kind: "clip", start: item.sourceIn, length: played });
    filler(item.frames - played);
  }
  return out;
}

/**
 * Blender's scene rate must equal the source's, or strips play at the wrong
 * speed; the NLE frame-rate pick is only the fallback when it's unknown.
 */
export async function serializeTimelineBlend(
  options: TimelineExportOptions
): Promise<Blob> {
  return writeBlendProject({
    // At their speed: Blender has none, so its plan gives each its place in the render, its source at 1×.
    keepRanges: options.keepRanges,
    duration: options.duration,
    mediaFileName: options.mediaFileName,
    frameRate: options.sourceFrameRate ?? frameRateRational(options.frameRate),
    withVideo: options.withVideo,
    withAudio: options.withAudio,
    width: options.width ?? 1920,
    height: options.height ?? 1080,
  });
}

/** Trigger a browser download for an XML/FCPXML string or AAF/.blend blob. */
export function downloadTimelineBlob(
  data: string | Blob,
  filename: string,
  mime: string
): void {
  const blob =
    typeof data === "string"
      ? new Blob([data], { type: `${mime};charset=utf-8` })
      : data;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export async function downloadTimelineExport(
  format: TimelineExportFormat,
  options: TimelineExportOptions
): Promise<void> {
  const base = (options.projectName || options.mediaFileName || "edited").replace(
    /\.[^.]+$/,
    ""
  );
  const ext = timelineExtension(format);
  const filename = `${base}.edited.${ext}`;

  if (format === "aaf") {
    const blob = await serializeTimelineAaf(options);
    downloadTimelineBlob(blob, filename, "application/octet-stream");
    return;
  }

  if (format === "blender") {
    const blob = await serializeTimelineBlend(options);
    downloadTimelineBlob(blob, filename, "application/x-blender");
    return;
  }

  if (format === "reaper") {
    downloadTimelineBlob(
      serializeReaperRpp(options),
      filename,
      "application/x-reaper-project"
    );
    return;
  }

  if (format === "samplitude") {
    downloadTimelineBlob(
      serializeSamplitudeEdl(options),
      filename,
      "text/plain"
    );
    return;
  }

  const xml = serializeTimelineXml(options, format);
  const mime = format === "fcpx" ? "application/xml" : "text/xml";
  downloadTimelineBlob(xml, filename, mime);
}
