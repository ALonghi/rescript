/**
 * The `manifest.json` of a `.rescript` project bundle: what it is, and the
 * project's edit state and settings. Built from a saved project on export;
 * parsed and validated strictly on import, since a bundle is untrusted input.
 *
 * Versioning: `schemaVersion` is bumped whenever the shape changes in a way an
 * older reader would misread. A newer reader upgrades older manifests one
 * version at a time through {@link MIGRATIONS} before validating them against
 * the current shape; a manifest from a newer Rescript is refused with
 * "newer-version" rather than half-read. Fields added to the current version
 * that old readers can safely ignore don't need a bump (unknown fields are
 * dropped, never copied).
 */

import { cutText } from "../cutText";
import { isTranscriptSource, type TranscriptSource } from "../source";
import {
  DEFAULT_TRANSCRIPT_LANGUAGE,
  isTranscriptLanguage,
  type TranscriptLanguage,
} from "../languages";
import type { MediaKind } from "../media";
import type { Insertion, ManualCut, Marker, SceneBoundary, SpeakerInfo, SpeedRegion, Word } from "../types";
import { normalizeInsertions } from "../insertions";
import { anchoredMarkers, normalizeMarkers } from "../markers";
import { normalizeSpeedRegions } from "../speed";
import { normalizeCaptionSettings, type CaptionSettings } from "../captionStyle";
import { normalizeAudioSettings, type AudioSettings } from "../audio/settings";
import { normalizeVolumeRegions, type VolumeRegion } from "../audio/regions";
import { BundleError } from "./errors";

export const BUNDLE_FORMAT = "rescript-project";
export const BUNDLE_SCHEMA_VERSION = 1;
/** File extension of a bundle, with the dot. */
export const BUNDLE_EXTENSION = ".rescript";
export const BUNDLE_MIME_TYPE = "application/x-rescript-project";
export const MANIFEST_PATH = "manifest.json";
/** Folder inside the bundle that holds the media, when included. */
export const MEDIA_DIR = "media/";

/** Caps on what an imported manifest may contain. Generous for real projects
 *  (ten hours of speech is ~100k words), small enough to bound memory. */
export const MANIFEST_LIMITS = {
  /** manifest.json itself. */
  bytes: 128 * 1024 * 1024,
  words: 1_000_000,
  manualCuts: 1_000_000,
  sceneBoundaries: 1_000_000,
  speakers: 10_000,
  wordText: 10_000,
  name: 1024,
  speakerName: 1024,
  /** Longest media the editor would ever hold: a week. */
  seconds: 7 * 24 * 3600,
  /** Thumbnail data URL. */
  thumbnail: 1024 * 1024,
  mediaType: 255,
  shortText: 128,
} as const;

/** The project inside a bundle: everything a saved project has but its media. */
export interface BundleProject {
  name: string;
  mediaKind: MediaKind;
  /** Media duration in seconds. */
  duration: number;
  source: TranscriptSource;
  transcriptLanguage: TranscriptLanguage;
  /** Epoch milliseconds, as in the library it came from. */
  createdAt: number;
  updatedAt: number;
  showDeleted: boolean;
  words: Word[];
  manualCuts: ManualCut[];
  sceneBoundaries: SceneBoundary[];
  speakers: SpeakerInfo[];
  /**
   * Burned-in caption settings, when the project has any. Optional and
   * read leniently (normalizeCaptionSettings), so bundles from before
   * captions, or from a newer build with more caption options, still open.
   */
  captions?: CaptionSettings;
  /**
   * Voice leveling and loudness target, and volume set on selections, when
   * the project has them. Read leniently like captions.
   */
  audio?: AudioSettings;
  volumeRegions?: VolumeRegion[];
  /**
   * Pauses and copies added to the edit, when it has any. Read leniently, and
   * copies kept inside the media (normalizeInsertions with `duration`).
   */
  insertions?: Insertion[];
  /** Speed set on stretches, when it has any (normalizeSpeedRegions). */
  speedRegions?: SpeedRegion[];
  /** Markers, when it has any (normalizeMarkers); none inside an insertion the project doesn't have (anchoredMarkers). */
  markers?: Marker[];
  /** Library poster frame (JPEG/PNG data URL), when the project had one. */
  thumbnail?: string;
}

/**
 * A project's pauses, copies and markers as a bundle carries them, on the
 * way out and on the way in: copies inside the media, and markers inside
 * only the insertions there are. Null for a list the project doesn't have.
 */
function editAnchors(
  insertions: unknown,
  markers: unknown,
  duration: number
): { insertions: Insertion[] | null; markers: Marker[] | null } {
  const kept = insertions === undefined ? null : normalizeInsertions(insertions, duration);
  return {
    insertions: kept,
    markers: markers === undefined ? null : anchoredMarkers(normalizeMarkers(markers), kept ?? []),
  };
}

/** The project's media, described whether or not the bundle carries it. */
export interface BundleMedia {
  /** File name the media had (also the project's name in the library). */
  name: string;
  /** MIME type ("" if the browser didn't know it). */
  type: string;
  /** Size in bytes. */
  size: number;
  /**
   * `sha256:<hex>` over the first and last MiB and the size (see
   * lib/bundle/mediaIdentity.ts): a cheap check that a relinked file has the
   * same content. Absent if it couldn't be computed.
   */
  sampleHash?: string;
  /** Whether the media file is inside the bundle (at {@link path}). */
  included: boolean;
  /** Path of the media entry in the bundle, when included. */
  path?: string;
}

export interface BundleManifest {
  format: typeof BUNDLE_FORMAT;
  schemaVersion: typeof BUNDLE_SCHEMA_VERSION;
  /** Version of Rescript that wrote the bundle. Informational. */
  appVersion: string;
  /** ISO 8601 time of the export. Informational. */
  exportedAt: string;
  project: BundleProject;
  media: BundleMedia;
}

/**
 * Upgrades from version N to N + 1, keyed by N, applied in order to manifests
 * older than {@link BUNDLE_SCHEMA_VERSION}. Each takes and returns the raw
 * parsed JSON (validation happens once, after the last step), and must set
 * `schemaVersion` to N + 1.
 *
 * Example, when v2 renames `project.showDeleted`:
 *   1: (m) => { const { showDeleted, ...p } = m.project; return { ...m, schemaVersion: 2, project: { ...p, revealCuts: showDeleted } }; }
 */
export type ManifestMigration = (manifest: Record<string, unknown>) => Record<string, unknown>;
export const MIGRATIONS: Readonly<Record<number, ManifestMigration>> = {};

/** Bring a parsed manifest of any known older version up to the current one. */
export function migrateManifest(
  raw: Record<string, unknown>,
  migrations: Readonly<Record<number, ManifestMigration>> = MIGRATIONS,
  target: number = BUNDLE_SCHEMA_VERSION
): Record<string, unknown> {
  let version = raw.schemaVersion;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new BundleError("invalid-manifest", "schemaVersion must be a positive integer.");
  }
  if (version > target) {
    throw new BundleError("newer-version", `Bundle schema ${version} is newer than ${target}.`, {
      version,
    });
  }
  let current = raw;
  while (version < target) {
    const step = migrations[version];
    if (!step) {
      throw new BundleError("unsupported-version", `No migration from schema ${version}.`, {
        version,
      });
    }
    current = step(current);
    if (current.schemaVersion !== version + 1) {
      throw new Error(`Migration from schema ${version} did not advance the version.`);
    }
    version += 1;
  }
  return current;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function fail(path: string, problem: string): never {
  throw new BundleError("invalid-manifest", `${path}: ${problem}`);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function obj(value: unknown, path: string): Json {
  if (!isObject(value)) fail(path, "expected an object");
  return value;
}

function arr(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(path, "expected an array");
  if (value.length > max) fail(path, `more than ${max} items`);
  return value;
}

function str(value: unknown, path: string, max: number): string {
  if (typeof value !== "string") fail(path, "expected a string");
  if (value.length > max) fail(path, `longer than ${max} characters`);
  return value;
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail(path, "expected a boolean");
  return value;
}

function num(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "expected a finite number");
  if (value < min || value > max) fail(path, `out of range [${min}, ${max}]`);
  return value;
}

function int(value: unknown, path: string, min: number, max: number): number {
  const n = num(value, path, min, max);
  if (!Number.isSafeInteger(n)) fail(path, "expected an integer");
  return n;
}

/** Control characters out, so a name is safe as a file name / window title. */
function cleanName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

function uniqueIds(items: Array<{ id: number }>, path: string): void {
  const seen = new Set<number>();
  for (const { id } of items) {
    if (seen.has(id)) fail(path, `duplicate id ${id}`);
    seen.add(id);
  }
}

const L = MANIFEST_LIMITS;
const MAX_ID = Number.MAX_SAFE_INTEGER;
const MIN_ID = Number.MIN_SAFE_INTEGER;

function parseWords(value: unknown): Word[] {
  const words = arr(value, "project.words", L.words).map((raw, i): Word => {
    const p = `project.words[${i}]`;
    const w = obj(raw, p);
    const start = num(w.start, `${p}.start`, 0, L.seconds);
    const end = num(w.end, `${p}.end`, 0, L.seconds);
    if (end < start) fail(p, "ends before it starts");
    return {
      id: int(w.id, `${p}.id`, MIN_ID, MAX_ID),
      text: str(w.text, `${p}.text`, L.wordText),
      start,
      end,
      speaker: int(w.speaker, `${p}.speaker`, -1, MAX_ID),
      deleted: bool(w.deleted, `${p}.deleted`),
    };
  });
  uniqueIds(words, "project.words");
  return words;
}

function parseManualCuts(value: unknown): ManualCut[] {
  const cuts = arr(value, "project.manualCuts", L.manualCuts).map((raw, i): ManualCut => {
    const p = `project.manualCuts[${i}]`;
    const c = obj(raw, p);
    const start = num(c.start, `${p}.start`, 0, L.seconds);
    const end = num(c.end, `${p}.end`, 0, L.seconds);
    if (end < start) fail(p, "ends before it starts");
    return { id: int(c.id, `${p}.id`, MIN_ID, MAX_ID), start, end };
  });
  uniqueIds(cuts, "project.manualCuts");
  return cuts;
}

function parseSceneBoundaries(value: unknown): SceneBoundary[] {
  const boundaries = arr(value, "project.sceneBoundaries", L.sceneBoundaries).map(
    (raw, i): SceneBoundary => {
      const p = `project.sceneBoundaries[${i}]`;
      const b = obj(raw, p);
      return {
        id: int(b.id, `${p}.id`, MIN_ID, MAX_ID),
        time: num(b.time, `${p}.time`, 0, L.seconds),
      };
    }
  );
  uniqueIds(boundaries, "project.sceneBoundaries");
  return boundaries;
}

function parseSpeakers(value: unknown): SpeakerInfo[] {
  const speakers = arr(value, "project.speakers", L.speakers).map((raw, i): SpeakerInfo => {
    const p = `project.speakers[${i}]`;
    const s = obj(raw, p);
    return {
      id: int(s.id, `${p}.id`, 0, MAX_ID),
      name: cleanName(str(s.name, `${p}.name`, L.speakerName)),
    };
  });
  uniqueIds(speakers, "project.speakers");
  return speakers;
}

const THUMBNAIL_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

function parseThumbnail(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const thumb = str(value, "project.thumbnail", L.thumbnail);
  if (!THUMBNAIL_RE.test(thumb)) fail("project.thumbnail", "not an image data URL");
  return thumb;
}

/**
 * Something the import should mention: a value valid in a newer Rescript that
 * this one doesn't know, replaced by the default (the project still opens).
 */
export interface ManifestNotice {
  kind: "setting-reset";
  setting: "source" | "transcriptLanguage";
  /** The value in the file (for logs; not shown verbatim). */
  value: string;
}

function parseProject(value: unknown, notices: ManifestNotice[]): BundleProject {
  const p = obj(value, "project");
  const name = cleanName(str(p.name, "project.name", L.name));
  if (!name) fail("project.name", "empty");
  if (p.mediaKind !== "video" && p.mediaKind !== "audio") {
    fail("project.mediaKind", 'expected "video" or "audio"');
  }
  const now = Date.now();
  const createdAt =
    p.createdAt === undefined ? now : num(p.createdAt, "project.createdAt", 0, 8.64e15);
  const updatedAt =
    p.updatedAt === undefined ? createdAt : num(p.updatedAt, "project.updatedAt", 0, 8.64e15);
  const thumbnail = parseThumbnail(p.thumbnail);
  const duration = num(p.duration, "project.duration", 0, L.seconds);
  const edit = editAnchors(p.insertions, p.markers, duration);
  return {
    name,
    mediaKind: p.mediaKind,
    duration,
    // Settings a newer Rescript may have more values for (a new speech model,
    // a new language) fall back to the defaults instead of refusing the file,
    // and say so (see ManifestNotice).
    source: setting(p.source, isTranscriptSource, "base", "source", notices),
    transcriptLanguage: setting(
      p.transcriptLanguage,
      isTranscriptLanguage,
      DEFAULT_TRANSCRIPT_LANGUAGE,
      "transcriptLanguage",
      notices
    ),
    createdAt,
    updatedAt,
    showDeleted: bool(p.showDeleted, "project.showDeleted"),
    words: parseWords(p.words),
    manualCuts: p.manualCuts === undefined ? [] : parseManualCuts(p.manualCuts),
    sceneBoundaries:
      p.sceneBoundaries === undefined ? [] : parseSceneBoundaries(p.sceneBoundaries),
    speakers: p.speakers === undefined ? [] : parseSpeakers(p.speakers),
    ...(p.captions !== undefined ? { captions: normalizeCaptionSettings(p.captions) } : {}),
    ...(p.audio !== undefined ? { audio: normalizeAudioSettings(p.audio) } : {}),
    ...(p.volumeRegions !== undefined
      ? { volumeRegions: normalizeVolumeRegions(p.volumeRegions) }
      : {}),
    ...(edit.insertions ? { insertions: edit.insertions } : {}),
    ...(p.speedRegions !== undefined ? { speedRegions: normalizeSpeedRegions(p.speedRegions) } : {}),
    ...(edit.markers ? { markers: edit.markers } : {}),
    ...(thumbnail ? { thumbnail } : {}),
  };
}

/** A known setting value, or the default — noting the reset if the file had one we don't know. */
function setting<T>(
  value: unknown,
  known: (v: unknown) => v is T,
  fallback: T,
  name: ManifestNotice["setting"],
  notices: ManifestNotice[]
): T {
  if (known(value)) return value;
  if (value !== undefined && value !== null) {
    notices.push({ kind: "setting-reset", setting: name, value: cutText(String(value), 64) });
  }
  return fallback;
}

const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const SAMPLE_HASH_RE = /^sha256:[0-9a-f]{64}$/;
/** One file directly inside media/, no path tricks. */
const MEDIA_PATH_RE = /^media\/[^/\\\u0000-\u001f\u007f]{1,255}$/;

function parseMedia(value: unknown): BundleMedia {
  const m = obj(value, "media");
  const name = cleanName(str(m.name, "media.name", L.name));
  if (!name) fail("media.name", "empty");
  const type = str(m.type, "media.type", L.mediaType);
  if (type !== "" && !MEDIA_TYPE_RE.test(type)) fail("media.type", "not a MIME type");
  const included = bool(m.included, "media.included");
  let path: string | undefined;
  if (included) {
    path = str(m.path, "media.path", 512);
    if (!MEDIA_PATH_RE.test(path) || path === "media/." || path === "media/..") {
      fail("media.path", "not a file directly inside media/");
    }
  } else if (m.path !== undefined) {
    fail("media.path", "set although the media is not included");
  }
  let sampleHash: string | undefined;
  if (m.sampleHash !== undefined) {
    sampleHash = str(m.sampleHash, "media.sampleHash", 80);
    if (!SAMPLE_HASH_RE.test(sampleHash)) fail("media.sampleHash", "malformed");
  }
  return {
    name,
    type,
    size: int(m.size, "media.size", 0, Number.MAX_SAFE_INTEGER),
    ...(sampleHash ? { sampleHash } : {}),
    included,
    ...(path ? { path } : {}),
  };
}

/**
 * Parse and validate a manifest from its JSON text. Throws {@link BundleError}:
 * "not-a-bundle" when it isn't a Rescript manifest at all, "newer-version" /
 * "unsupported-version" for versions this build can't read, and
 * "invalid-manifest" (with the offending field in the message) otherwise.
 *
 * The result is built field by field from what was validated; nothing from the
 * input object is passed through, so unknown fields can't ride along.
 */
export function parseManifest(
  text: string,
  migrations: Readonly<Record<number, ManifestMigration>> = MIGRATIONS
): BundleManifest {
  return parseManifestWithNotices(text, migrations).manifest;
}

/** {@link parseManifest}, plus what was reset to a default along the way. */
export function parseManifestWithNotices(
  text: string,
  migrations: Readonly<Record<number, ManifestMigration>> = MIGRATIONS
): { manifest: BundleManifest; notices: ManifestNotice[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BundleError("invalid-manifest", "manifest.json is not valid JSON.");
  }
  if (!isObject(raw) || raw.format !== BUNDLE_FORMAT) {
    throw new BundleError("not-a-bundle", "Not a Rescript project manifest.");
  }
  const m = migrateManifest(raw, migrations);
  const notices: ManifestNotice[] = [];
  const manifest: BundleManifest = {
    format: BUNDLE_FORMAT,
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    appVersion: str(m.appVersion ?? "", "appVersion", L.shortText),
    exportedAt: str(m.exportedAt ?? "", "exportedAt", L.shortText),
    project: parseProject(m.project, notices),
    media: parseMedia(m.media),
  };
  return { manifest, notices };
}

/** A media file name made safe to use as a single path segment inside the bundle. */
export function bundleMediaPath(name: string): string {
  const flat = cleanName(name).replace(/[/\\]+/g, "_").replace(/^\.+/, "");
  // Keep the end (the extension), cut on code points: slicing UTF-16 could
  // split a surrogate pair, and a lone surrogate doesn't survive UTF-8 (the
  // ZIP entry name would then differ from the manifest's path).
  const safe = Array.from(flat).slice(-200).join("") || "media";
  return `${MEDIA_DIR}${safe}`;
}

/** What {@link buildManifest} needs from a saved project. */
export interface ManifestSource {
  name: string;
  mediaKind: MediaKind;
  duration: number;
  source: TranscriptSource;
  transcriptLanguage: TranscriptLanguage;
  createdAt: number;
  updatedAt: number;
  showDeleted: boolean;
  words: Word[];
  manualCuts?: ManualCut[];
  sceneBoundaries?: SceneBoundary[];
  speakers?: SpeakerInfo[];
  captions?: CaptionSettings;
  audio?: AudioSettings;
  volumeRegions?: VolumeRegion[];
  insertions?: Insertion[];
  speedRegions?: SpeedRegion[];
  markers?: Marker[];
  thumbnail?: string;
  media: { type: string; size: number };
}

/**
 * The manifest for exporting `project`. Copies only the known fields (a stored
 * record can carry device-local ones, such as the desktop source path, which
 * must not leave the machine).
 */
export function buildManifest(
  project: ManifestSource,
  {
    includeMedia,
    sampleHash,
    appVersion,
    exportedAt = new Date(),
  }: { includeMedia: boolean; sampleHash?: string | null; appVersion: string; exportedAt?: Date }
): BundleManifest {
  const thumbnail =
    project.thumbnail && THUMBNAIL_RE.test(project.thumbnail) && project.thumbnail.length <= L.thumbnail
      ? project.thumbnail
      : undefined;
  const edit = editAnchors(project.insertions ?? [], project.markers ?? [], project.duration);
  return {
    format: BUNDLE_FORMAT,
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    appVersion: appVersion.slice(0, L.shortText),
    exportedAt: exportedAt.toISOString(),
    project: {
      name: project.name,
      mediaKind: project.mediaKind,
      duration: project.duration,
      source: project.source,
      transcriptLanguage: project.transcriptLanguage,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      showDeleted: project.showDeleted,
      words: project.words.map(({ id, text, start, end, speaker, deleted }) => ({
        id,
        text,
        start,
        end,
        speaker,
        deleted,
      })),
      manualCuts: (project.manualCuts ?? []).map(({ id, start, end }) => ({ id, start, end })),
      sceneBoundaries: (project.sceneBoundaries ?? []).map(({ id, time }) => ({ id, time })),
      speakers: (project.speakers ?? []).map(({ id, name }) => ({ id, name })),
      ...(project.captions ? { captions: normalizeCaptionSettings(project.captions) } : {}),
      ...(project.audio ? { audio: normalizeAudioSettings(project.audio) } : {}),
      ...(project.volumeRegions && project.volumeRegions.length > 0
        ? { volumeRegions: normalizeVolumeRegions(project.volumeRegions) }
        : {}),
      ...(edit.insertions && edit.insertions.length > 0 ? { insertions: edit.insertions } : {}),
      ...(project.speedRegions && project.speedRegions.length > 0
        ? { speedRegions: normalizeSpeedRegions(project.speedRegions) }
        : {}),
      ...(edit.markers && edit.markers.length > 0 ? { markers: edit.markers } : {}),
      ...(thumbnail ? { thumbnail } : {}),
    },
    media: {
      name: project.name,
      type: project.media.type,
      size: project.media.size,
      ...(sampleHash ? { sampleHash } : {}),
      included: includeMedia,
      ...(includeMedia ? { path: bundleMediaPath(project.name) } : {}),
    },
  };
}
