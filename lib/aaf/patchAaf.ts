/**
 * Write an AAF composition of the edit (./aafPlan.ts) by patching the
 * vendored scaffold (public/vendor/aaf/scaffold.aaf, made by
 * scripts/generate-aaf-scaffold.py).
 *
 * The scaffold is a TopLevel CompositionMob whose tracks hold one template of
 * each component the export writes: on the picture a SourceClip, a Filler and
 * a Motion Control effect, on the sound a SourceClip and a Filler, on its
 * event track a marker. An AAF object is a storage in the compound file, its
 * properties a stream in it (./aafProperties.ts), and a track's components a
 * vector of storages under keys its index lists. So each component the plan
 * has is a copy of its template's storage under the next key, its values
 * written in, and the templates are dropped. The media's name and URL are
 * swapped in, and the edit rate retargeted.
 */

import * as CFB from "cfb";
import { mediaFrames, pictureFrames } from "../frameGrid";
import { pictureSeconds } from "../pictureEnd";
import { freeUnusedSectors } from "./compoundFile";
import type { AafMarker, AafPictureItem, AafPlan, AafSoundItem } from "./aafPlan";
import {
  auidBytes,
  indirectRational,
  indirectString,
  int32,
  int64,
  property,
  rational,
  string,
  withProperty,
  type Rational,
} from "./aafProperties";

const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
const SCAFFOLD_URL = `${BASE_PATH}/vendor/aaf/scaffold.aaf`;

/** Must match scripts/generate-aaf-scaffold.py */
const MARKER_NAME = "RESCRIPT_MEDIA_PLACEHOLDER"; // 26 chars
const PICTURE_SLOT = 1;
const SOUND_SLOT = 2;

/** Where the scaffold's objects are: its mobs (source, master, composition) and the composition's tracks. */
const MOBS = "Root Entry/Header-2/Content-3b03/Mobs-1901";
const COMPOSITION = `${MOBS}{2}/`;
const TRACKS = { picture: `${COMPOSITION}Slots-4403{0}/Segment-4803/`, sound: `${COMPOSITION}Slots-4403{1}/Segment-4803/`, markers: `${COMPOSITION}Slots-4403{2}/Segment-4803/` };

/** Each template's class, as its storage's CLSID (the class AUID in AAF's byte order). */
const CLASS = {
  clip: "0101010d01010011060e2b3402060101",
  filler: "0101010d01010009060e2b3402060101",
  speed: "0101010d0101000a060e2b3402060101",
  marker: "0101010d01010041060e2b3402060101",
} as const;

/** Property IDs. */
const PID = {
  length: 0x0202,
  startTime: 0x1201,
  position: 0x0601,
  comment: 0x0602,
  describedSlots: 0x6102,
  definition: 0x4c01,
  constantValue: 0x4d01,
  pointValue: 0x1a02,
  pointTime: 0x1a03,
  tagName: 0x5001,
  tagValue: 0x5003,
  timelineEditRate: 0x4b01,
  eventEditRate: 0x4901,
  urlString: 0x4001,
} as const;

/** Motion Control's parameters the export writes (their ParameterDef IDs). */
const SPEED_RATIO = auidBytes("72559a80-24d7-11d3-8a50-0050040ef7d2");
const SPEED_MAP = auidBytes("8d56827c-847e-11d5-935a-50f857c10000");
const SPEED_OFFSET_MAP = auidBytes("8d56827d-847e-11d5-935a-50f857c10000");

export type AafFrameRate = "23.976" | "24" | "25" | "29.97" | "30" | "50" | "59.94" | "60";

const FRAME_RATE_RATIONAL: Record<AafFrameRate, { num: number; den: number }> = {
  "23.976": { num: 24000, den: 1001 },
  "24": { num: 24, den: 1 },
  "25": { num: 25, den: 1 },
  "29.97": { num: 30000, den: 1001 },
  "30": { num: 30, den: 1 },
  "50": { num: 50, den: 1 },
  "59.94": { num: 60000, den: 1001 },
  "60": { num: 60, den: 1 },
};

export interface AafExportInput {
  /** What the composition plays (./aafPlan.ts), at `frameRate`. */
  plan: AafPlan;
  /** Original media duration in seconds: the container's, its sound's (the source's sound length). */
  duration: number;
  /** Where its picture ends, in seconds (lib/pictureEnd.ts; the source's picture length); its duration when absent or null. */
  pictureEnd?: number | null;
  mediaFileName: string;
  frameRate: AafFrameRate;
  /** Include a picture track (false for audio-only projects). */
  withVideo: boolean;
  /** Include a sound track. */
  withAudio: boolean;
}

let scaffoldPromise: Promise<ArrayBuffer> | null = null;

async function loadScaffold(): Promise<ArrayBuffer> {
  if (!scaffoldPromise) {
    scaffoldPromise = fetch(SCAFFOLD_URL)
      .then((r) => {
        if (!r.ok) throw new Error("Could not load the AAF export template.");
        return r.arrayBuffer();
      })
      .catch((err) => {
        scaffoldPromise = null;
        throw err;
      });
  }
  return scaffoldPromise;
}

/**
 * Pad / truncate to the scaffold placeholder width so we can patch in place.
 * When truncating, keep the file extension so NLE relink-by-name still works.
 */
export function fitAafMediaName(fileName: string): string {
  const base = fileName || "media";
  const width = MARKER_NAME.length;
  if (base.length === width) return base;
  if (base.length < width) return base.padEnd(width, " ");

  const lastDot = base.lastIndexOf(".");
  const ext = lastDot > 0 ? base.slice(lastDot) : "";
  const stem = lastDot > 0 ? base.slice(0, lastDot) : base;
  if (!ext || ext.length >= width) return base.slice(0, width);
  return (stem.slice(0, width - ext.length) + ext).padEnd(width, " ");
}

/** file:// URL for AAF NetworkLocator (percent-encoded; variable-length rewrite). */
export function aafMediaFileUrl(fileName: string): string {
  const encoded = (fileName || "media")
    .split("/")
    .map((p) => encodeURIComponent(p))
    .join("/");
  return `file:///${encoded}`;
}

export function secondsToFrames(seconds: number, frameRate: AafFrameRate): number {
  const { num, den } = FRAME_RATE_RATIONAL[frameRate];
  return Math.max(0, Math.round((seconds * num) / den));
}

/** `from` replaced by `to` (as long) wherever it is in `buf`, in UTF-16LE. */
function replaceUtf16InPlace(buf: Uint8Array, from: string, to: string): void {
  if (from.length !== to.length) throw new Error("AAF in-place replace requires equal-length strings.");
  const needle = string(from).subarray(0, from.length * 2);
  const replacement = string(to).subarray(0, to.length * 2);
  outer: for (let i = 0; i <= buf.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) continue outer;
    }
    buf.set(replacement, i);
    i += needle.length - 1;
  }
}

/** A strong-reference vector's index: these keys, in this order. */
function vectorIndex(keys: readonly number[], nextFreeKey: number): Uint8Array {
  const buf = new Uint8Array(12 + keys.length * 4);
  const view = new DataView(buf.buffer);
  view.setUint32(0, keys.length, true);
  view.setUint32(4, nextFreeKey, true);
  view.setUint32(8, 0xffffffff, true);
  keys.forEach((key, i) => view.setUint32(12 + i * 4, key, true));
  return buf;
}

function bytesOf(content: CFB.CFB$Blob | undefined | null): Uint8Array {
  if (content == null) return new Uint8Array();
  return content instanceof Uint8Array ? new Uint8Array(content) : Uint8Array.from(content);
}

function same(a: Uint8Array | null, b: Uint8Array): boolean {
  return !!a && a.length === b.length && a.every((x, i) => x === b[i]);
}

/** A template's storages, by their path under its own (its own: ""). */
type Template = Map<string, CFB.CFB$Entry>;

/** The compound file being written: its entries by path, and the templates taken out of it. */
class Storage {
  constructor(private readonly cfb: CFB.CFB$Container) {}

  /** Each entry whose path matches `test`, its content replaced by `patch`'s. */
  patch(test: (path: string) => boolean, patch: (content: Uint8Array, path: string) => Uint8Array) {
    this.cfb.FullPaths.forEach((path, i) => {
      const entry = this.cfb.FileIndex[i];
      if (entry?.type === 2 && test(path)) entry.content = patch(bytesOf(entry.content), path);
    });
  }

  /** The components of the vector at `track`, removed from the file, as templates by their class. */
  takeTemplates(track: string): Map<string, Template> {
    const prefix = `${track}Components-1001{`;
    const byKey = new Map<string, Template>();
    const keep: number[] = [];
    this.cfb.FullPaths.forEach((path, i) => {
      const close = path.startsWith(prefix) ? path.indexOf("}/", prefix.length) : -1;
      if (close < 0) {
        keep.push(i);
        return;
      }
      const key = path.slice(prefix.length, close);
      const template = byKey.get(key) ?? new Map<string, CFB.CFB$Entry>();
      template.set(path.slice(close + 2), this.cfb.FileIndex[i]);
      byKey.set(key, template);
    });
    this.cfb.FullPaths = keep.map((i) => this.cfb.FullPaths[i]);
    this.cfb.FileIndex = keep.map((i) => this.cfb.FileIndex[i]);
    const byClass = new Map<string, Template>();
    for (const template of byKey.values()) byClass.set(String(template.get("")?.clsid ?? ""), template);
    return byClass;
  }

  /** `template` as component `key` of the vector at `track`, each stream patched by `patch` (by its path in the template). */
  plant(track: string, key: number, template: Template, patch: (content: Uint8Array, path: string) => Uint8Array) {
    const root = `${track}Components-1001{${key.toString(16)}}/`;
    for (const [path, entry] of template) {
      const content = entry.type === 2 ? patch(bytesOf(entry.content), path) : entry.content;
      this.cfb.FullPaths.push(root + path);
      this.cfb.FileIndex.push({ ...entry, content, size: content ? content.length : 0 } as CFB.CFB$Entry);
    }
  }
}

/** The template of `kind` from `templates`; throws when the scaffold has none. */
function templateOf(templates: Map<string, Template>, kind: keyof typeof CLASS): Template {
  const template = templates.get(CLASS[kind]);
  if (!template) throw new Error("Unexpected AAF scaffold.");
  return template;
}

/** A clip's or Filler's streams: its length and its source's first frame. */
function patchClip(item: { length: number; start?: number }) {
  return (content: Uint8Array, path: string) => {
    if (path !== "properties") return content;
    const sized = withProperty(content, PID.length, int64(item.length));
    return item.start === undefined ? sized : withProperty(sized, PID.startTime, int64(item.start));
  };
}

/** A Motion Control effect's streams: its length, its input's, and its parameters' values. */
function patchSpeed(item: Extract<AafPictureItem, { kind: "speed" }>, template: Template) {
  // Each parameter's storage, by the ParameterDef it refers to.
  const params = new Map<string, Uint8Array | null>();
  for (const [path, entry] of template) {
    const m = /^(Parameters-b03\{[0-9a-f]+\}\/)properties$/.exec(path);
    if (m) params.set(m[1], property(bytesOf(entry.content), PID.definition));
  }
  const paramOf = (path: string) => {
    const m = /^Parameters-b03\{[0-9a-f]+\}\//.exec(path);
    return m ? params.get(m[0]) ?? null : null;
  };
  const point = (content: Uint8Array, time: Rational, value: Rational) =>
    withProperty(withProperty(content, PID.pointTime, rational(time)), PID.pointValue, indirectRational(value));
  return (content: Uint8Array, path: string) => {
    if (path === "properties") return withProperty(content, PID.length, int64(item.length));
    if (path === "InputSegments-b02{0}/properties") return patchClip({ length: item.sourceLength, start: item.start })(content, "properties");
    const def = paramOf(path);
    if (same(def, SPEED_RATIO) && path.endsWith("}/properties")) return withProperty(content, PID.constantValue, indirectRational(item.ratio));
    if (same(def, SPEED_MAP) && path.endsWith("PointList-4e02{0}/properties")) return point(content, { num: 0, den: 1 }, item.speed);
    if (same(def, SPEED_OFFSET_MAP) && path.endsWith("PointList-4e02{0}/properties")) return point(content, { num: 0, den: 1 }, item.from);
    if (same(def, SPEED_OFFSET_MAP) && path.endsWith("PointList-4e02{1}/properties")) return point(content, { num: item.length, den: 1 }, item.to);
    return content;
  };
}

/** A marker's streams: its frame, its name (its comment, and its tagged comments), the track it marks. */
function patchMarker(marker: AafMarker, track: number) {
  return (content: Uint8Array, path: string) => {
    if (path === "properties") {
      const placed = withProperty(content, PID.position, int64(marker.position));
      return withProperty(withProperty(placed, PID.comment, string(marker.name)), PID.describedSlots, int32(track));
    }
    // A TaggedValue holding the comment: the Edit Protocol's "Comment", Avid's "_ATN_CRM_COM".
    const name = path.endsWith("/properties") ? property(content, PID.tagName) : null;
    if (name && (same(name, string("Comment")) || same(name, string("_ATN_CRM_COM")))) return withProperty(content, PID.tagValue, indirectString(marker.name));
    return content;
  };
}

/** The vector at `track` holding `items`, each planted by `plant` from its kind's template, the track `length` frames. */
function writeTrack<T extends { kind: string }>(
  storage: Storage,
  track: string,
  items: readonly T[],
  plant: (templates: Map<string, Template>, item: T, key: number) => void,
  length: number
) {
  const templates = storage.takeTemplates(track);
  items.forEach((item, key) => plant(templates, item, key));
  storage.patch((path) => path === `${track}Components-1001 index`, () => vectorIndex(items.map((_, key) => key), items.length));
  storage.patch((path) => path === `${track}properties`, (content) => withProperty(content, PID.length, int64(length)));
}

/** A metadata-only AAF composition: the NLE asks to relink to the original media file by name. */
export async function writeAafComposition(input: AafExportInput): Promise<Blob> {
  const { plan, duration, mediaFileName, frameRate, withVideo, withAudio } = input;
  if (!plan.picture.some((i) => i.kind !== "filler") && !plan.sound.some((i) => i.kind !== "filler")) {
    throw new Error("Everything has been deleted — nothing to export.");
  }
  if (!withVideo && !withAudio) throw new Error("Nothing to put on the timeline.");

  const cfb = CFB.parse(new Uint8Array(await loadScaffold()));
  const storage = new Storage(cfb);
  const rate = FRAME_RATE_RATIONAL[frameRate];
  const fittedName = fitAafMediaName(mediaFileName);

  storage.patch(
    () => true,
    (content, path) => {
      // NetworkLocator URL — variable-length rewrite so the path stays exact.
      if (/Locator-2f01\{0\}\/properties$/.test(path)) return withProperty(content, PID.urlString, string(aafMediaFileUrl(mediaFileName)));
      replaceUtf16InPlace(content, MARKER_NAME, fittedName);
      return content;
    }
  );

  writeTrack<AafPictureItem>(storage, TRACKS.picture, withVideo ? plan.picture : [], (templates, item, key) => {
    const template = templateOf(templates, item.kind);
    storage.plant(TRACKS.picture, key, template, item.kind === "speed" ? patchSpeed(item, template) : patchClip(item));
  }, withVideo ? plan.frames : 0);
  writeTrack<AafSoundItem>(storage, TRACKS.sound, withAudio ? plan.sound : [], (templates, item, key) => {
    storage.plant(TRACKS.sound, key, templateOf(templates, item.kind), patchClip(item));
  }, withAudio ? plan.frames : 0);
  const marked = withVideo ? PICTURE_SLOT : SOUND_SLOT;
  writeTrack<AafMarker & { kind: "marker" }>(storage, TRACKS.markers, plan.markers.map((m) => ({ ...m, kind: "marker" as const })), (templates, marker, key) => {
    storage.plant(TRACKS.markers, key, templateOf(templates, "marker"), patchMarker(marker, marked));
  }, 0);

  // Every track's edit rate; the media's length on the source mob's tracks.
  storage.patch(
    (path) => /Slots-4403\{\d+\}\/properties$/.test(path),
    (content) => {
      const pid = property(content, PID.timelineEditRate) ? PID.timelineEditRate : property(content, PID.eventEditRate) ? PID.eventEditRate : null;
      return pid === null ? content : withProperty(content, pid, rational(rate));
    }
  );
  // The media's lengths on the source mob's tracks, and its master mob's clips of them: the picture's
  // frames (it can end before the sound does) and the sound's.
  const lengths = [pictureFrames(pictureSeconds(input), rate), mediaFrames(duration, rate)];
  const mobSlot = new RegExp(`^${MOBS}\\{[01]\\}/Slots-4403\\{([01])\\}/Segment-4803/properties$`);
  storage.patch(
    (path) => mobSlot.test(path),
    (content, path) => withProperty(content, PID.length, int64(lengths[Number(mobSlot.exec(path)![1])]))
  );

  CFB.utils.cfb_gc(cfb);
  const out = CFB.write(cfb, { type: "array" }) as number[] | Uint8Array;
  const bytes = new Uint8Array(out.length);
  bytes.set(out);
  return new Blob([freeUnusedSectors(bytes)], { type: "application/octet-stream" });
}
