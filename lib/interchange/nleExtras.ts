/**
 * What @chatoctopus/timeline's FCPXML and FCP7 XML writers don't write —
 * speed, and where a retimed clip plays — added to their output, with the
 * markers.
 *
 * The writers' model has no speed: a clip's source range is also its length
 * on the timeline, and they reject one that runs past the media's end. So
 * they're given each clip's source range in source time (its own length,
 * which is always inside the media), and this puts every clip and gap on the
 * frame grid where the edit plays it ({@link frameSpine}), retimes the
 * sped-up or slowed-down clips and puts the markers in:
 *
 * - FCPXML: every spine element's `offset` and `duration` on the grid; a
 *   retimed clip has a linear `<timeMap>` from its own (local) time to the
 *   media's, its `start` in local time. FCP shows, at each of its frames, the
 *   source frame at or before where the map puts that frame's start
 *   (`frameSampling`'s default, "floor"); the render shows the one its
 *   position reaches in the frame's middle (lib/frameGrid.ts). So the map
 *   runs through the render's exact positions — its first frame at the
 *   render's phase, a step of the exact speed a frame — and FCP picks the
 *   render's source frame on every frame. The map's ends set the clip's
 *   range, so the line runs on over the media, from the clip's local time 0
 *   to the asset's end: an editor can extend the clip into the source.
 *   Markers are `<chapter-marker>`s inside the clip or gap they fall in, at
 *   its local time there.
 * - FCP7 XML (Premiere, Resolve): every clipitem's `start`–`end` on the grid
 *   and its source frames `in`–`out`; a retimed one has Premiere's Time Remap
 *   effect (`timeremap`) at its speed in percent; markers are sequence
 *   `<marker>`s. Its source frames are whole: a retimed clipitem steps the
 *   source at its speed from the render's first source frame, while the
 *   render's position there is a fraction of a frame into that one, which
 *   the format has no field for — so at a fractional speed the editor shows
 *   the frame next to the render's on some frames, whichever way it samples
 *   (tests/nleSampling.ts models Premiere's and Resolve's): its first frame,
 *   and every one at 1× or a whole speed, the render's.
 * - Neither points past the picture (lib/pictureEnd.ts): a clip's picture
 *   stops where the render's frames, or an editor's sampling of whole frames,
 *   would reach the frame after the picture's last, and one-frame clips hold
 *   the picture's last frame for the rest of its place, as the render does,
 *   while its sound plays on under them ({@link frameSpine}).
 *
 * A marker is on the frame its time rounds to, never past the edit's last.
 *
 * Both writers render each element as a self-closing tag until it has
 * children, with attribute values escaped, so the elements are found by
 * plain matching (and the tests pin the shapes this relies on).
 */
import type { HeldRange } from "../exportArgs";
import { floorDiv, frameGrid, framesBefore, mediaFrames, rawSourceFrame, TICKS_PER_SECOND, type GridSegment, type Speed } from "../frameGrid";
import type { MediaExtent } from "../pictureEnd";

export { mediaFrames } from "../frameGrid";

/** A marker on the edited timeline. */
export interface NleMarker {
  /** Edited seconds. */
  start: number;
  name: string;
}

/** One spine element as the writers emit them: a clip, or a gap (a pause). */
export type SpineItem = { kind: "clip"; range: HeldRange; offset: number; length: number } | { kind: "gap"; offset: number; length: number };

/** The ranges where the edit plays them, in seconds: gaps for holds, clips at their timeline length. */
export function spineOf(ranges: readonly HeldRange[]): SpineItem[] {
  const out: SpineItem[] = [];
  let offset = 0;
  const gap = (length: number) => {
    out.push({ kind: "gap", offset, length });
    offset += length;
  };
  for (const r of ranges) {
    if (r.holdBefore) gap(r.holdBefore.seconds);
    const length = (r.end - r.start) / (r.rate ?? 1);
    out.push({ kind: "clip", range: r, offset, length });
    offset += length;
    if (r.holdAfter) gap(r.holdAfter.seconds);
  }
  return out;
}

/** A clip on the frame grid (see {@link FrameItem}). */
export type FrameClip = Extract<SpineItem, { kind: "clip" }> & {
  at: number;
  /** Frames its picture plays; "hold"s show the picture's last frame for the rest of its place. */
  frames: number;
  /** Frames its sound plays: its whole place. */
  soundFrames: number;
  /** First source frame it plays: the render's (lib/frameGrid.ts). */
  sourceIn: number;
  /**
   * Source frames its picture plays from there (as many as it takes on the timeline at 1×, that many times its
   * speed at another): never past the picture's last, but where its range runs on past it; and its sound plays,
   * never past the media's end.
   */
  sourceFrames: number;
  soundSourceFrames: number;
  /** The render's source position on its first frame, (2·phase + 1) / 2q frames, and its speed p/q (lib/frameGrid.ts). */
  phase: number;
  speed: Speed;
};

/** A spine element on the frame grid: the frame it starts on and how many it plays. */
export type FrameItem =
  | (Extract<SpineItem, { kind: "gap" }> & { at: number; frames: number })
  | FrameClip
  /** One frame of a clip's place past its picture's end, showing the picture's last (`source`), picture alone. */
  | { kind: "hold"; at: number; frames: 1; source: number };

/**
 * How an editor takes a clip's source frames:
 * - `"exact"`: FCPXML's time map runs through the render's own positions
 *   ({@link addFcpxmlExtras}), so Final Cut shows the render's frame on every
 *   frame;
 * - `"stepped"`: FCP7 XML has whole source frames, stepped at the clip's
 *   speed from `in` (the render's first): Premiere shows the one at or before
 *   each step, `in` + ⌊j·s⌋, never past the render's; Resolve the nearest,
 *   `in` + ⌊j·s + ½⌋, up to one past it (tests/nleSampling.ts).
 */
export type NleSampling = "exact" | "stepped";

/**
 * Frames of segment `s` (from source frame `sourceIn`) an editor shows from
 * the picture's `picture` frames by `sampling`, the rest of its place held on
 * the picture's last: all of them, but where its frames run past the picture
 * by the grid's rounding alone — its last one's source the frame after the
 * picture's last, as when a range starting in the source's first frame can't
 * start a frame earlier (lib/frameGrid.ts) — those before that, and with
 * whole frames stepped from `in` those before Resolve's nearest one gets
 * there too. A range running on past the picture's end (a video that stops
 * before its sound) shows them all, its sound's source, as does one with none
 * inside the picture: it starts past it.
 */
function shownFrames(s: GridSegment, picture: number, sourceIn: number, sampling: NleSampling): number {
  if (rawSourceFrame(s, s.frames - 1) > picture) return s.frames;
  let shown = framesBefore(s, picture);
  if (sampling === "stepped") {
    const { p, q } = s.speed;
    // in + ⌊j·p/q + ½⌋ < picture ⟺ j < (2q·(picture − in) − q) / 2p.
    shown = Math.min(shown, Math.max(0, -floorDiv(-(2 * q * (picture - sourceIn) - q), 2 * p)));
  }
  return shown > 0 ? shown : s.frames;
}

/**
 * The spine of `ranges` on the frame grid at `fps` (lib/frameGrid.ts, the
 * render's), from `media`: every element where the render plays it, each clip
 * from the source frame the render starts it on — so an editor opening the
 * file shows the render's frames there, by its own `sampling`. A clip's sound
 * is bounded by the media's duration, its picture by the picture's end
 * (lib/pictureEnd.ts). A clip reaching the picture's end starts a frame
 * earlier rather than show one past it, as the render does, and where it
 * can't (it starts in the source's first frame) its picture stops at its last
 * frame inside the picture, "hold"s show that frame for the rest of its
 * place, as the render does, and its sound plays on under them. One running
 * on past the picture's end (a video that stops before its sound) plays its
 * sound there, and the editor shows its own end of the picture where the
 * render holds the last frame. Sound alone has no picture to hold. The
 * writers are given these source spans; the extras put each element where
 * `at`/`frames` say. A pause is a gap, as long as the render holds its frame.
 * An element that rounds to no frames (a clip under half a frame long, which
 * the render shows no frame of) is left out.
 */
export function frameSpine(ranges: readonly HeldRange[], fps: Fps, media: MediaExtent, sampling: NleSampling = "exact"): FrameItem[] {
  const grid = frameGrid(ranges, fps, media);
  const picture = grid.pictureFrames;
  const mediaEnd = mediaFrames(media.duration, fps);
  const out: FrameItem[] = [];
  const seconds = (ticks: number) => ticks / TICKS_PER_SECOND;
  const gap = (offset: number, length: number, at: number, frames: number) => {
    if (frames > 0) out.push({ kind: "gap", offset, length, at, frames });
  };
  for (const s of grid.segments) {
    const range = ranges[s.range];
    const { timing } = s;
    const at = seconds(s.at);
    if (range.holdBefore) gap(at - timing.beforeMs / 1000, timing.beforeMs / 1000, s.frame, s.lead);
    if (s.frames > 0) {
      const { p, q } = s.speed;
      const sourceIn = Math.min(mediaEnd - 1, Math.max(0, rawSourceFrame(s, 0)));
      const shown = media.withVideo === false ? s.frames : shownFrames(s, picture, sourceIn, sampling);
      const span = (frames: number) => (p === q ? frames : Math.max(1, Math.round((frames * p) / q)));
      // Its picture's source ends with the picture, but where it runs on past it with its sound.
      const pictureEnd = media.withVideo !== false && rawSourceFrame(s, shown - 1) < picture ? picture : mediaEnd;
      const clipAt = s.frame + s.lead;
      out.push({
        kind: "clip",
        range,
        offset: at,
        length: seconds(timing.ticks),
        at: clipAt,
        frames: shown,
        soundFrames: s.frames,
        sourceIn,
        sourceFrames: Math.max(1, Math.min(span(shown), pictureEnd - sourceIn)),
        soundSourceFrames: Math.max(1, Math.min(span(s.frames), mediaEnd - sourceIn)),
        phase: s.phase,
        speed: s.speed,
      });
      for (let k = shown; k < s.frames; k++) out.push({ kind: "hold", at: clipAt + k, frames: 1, source: picture - 1 });
    }
    if (range.holdAfter) gap(at + seconds(timing.ticks), timing.afterMs / 1000, s.frame + s.lead + s.frames, s.hold);
  }
  return out;
}

/** The spine element frame `frame` is in (past the end: the last), and its index: the elements are back to back. */
function itemAt(spine: readonly FrameItem[], frame: number): number {
  let lo = 0;
  let hi = spine.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frame < spine[mid].at + spine[mid].frames) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Frames everything in `spine` plays for. */
function spineFrames(spine: readonly FrameItem[]): number {
  const last = spine[spine.length - 1];
  return last ? last.at + last.frames : 0;
}

/** The frame a marker at `seconds` is on: the one its time rounds to, never past the last of `frames`. */
function markerFrame(seconds: number, fps: Fps, frames: number): number {
  return Math.min(Math.max(0, frames - 1), Math.max(0, Math.round((seconds * fps.num) / fps.den)));
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Frames per second as a rational (FCPXML times are `num/den s`). */
export interface Fps {
  num: number;
  den: number;
}

/** Seconds on the frame grid, as FCPXML writes them ("1001/30000s", "0s"). */
export function fcpTime(seconds: number, fps: Fps): string {
  return fcpFrames(Math.round((seconds * fps.num) / fps.den), fps);
}

/** A whole number of frames as an FCPXML time. */
function fcpFrames(frames: number, fps: Fps): string {
  return frames <= 0 ? "0s" : fcpSourceTime(frames, 1, fps);
}

/** `num / den` frames (num ≥ 0) as an exact FCPXML time, in lowest terms: "1001/60000s". */
function fcpSourceTime(num: number, den: number, fps: Fps): string {
  if (num <= 0) return "0s";
  const n = BigInt(num) * BigInt(fps.den);
  const d = BigInt(den) * BigInt(fps.num);
  const g = bigGcd(n, d);
  return d / g === BigInt(1) ? `${n / g}s` : `${n / g}/${d / g}s`;
}

function bigGcd(a: bigint, b: bigint): bigint {
  return b === BigInt(0) ? a : bigGcd(b, a % b);
}

/**
 * Where a retimed clip's own (local) clock starts, in frames: the last whole
 * frame from which its time map's line ({@link fcpTimeMap}) is still in the
 * media, under a frame of its speed in: ⌊(2·phase + 1) / 2p⌋.
 */
function retimedStart(item: FrameClip): number {
  return floorDiv(2 * item.phase + 1, 2 * item.speed.p);
}

/**
 * A retimed clip's time map, its first frame at local frame `local`
 * ({@link retimedStart}): one line, through the render's exact positions —
 * at its frame j's start, the render's source position in that frame's
 * middle, (2·phase + 1 + 2jp) / 2q frames, which Final Cut rounds down to the
 * render's frame — over as much of the media as the clip's clock reaches.
 * The map's first and last points set the clip's range (the DTD's "adjusted
 * time range"), so it runs from local time 0, under a frame of its speed into
 * the media, to where the line reaches the asset's end (`assetFrames`): an
 * editor can extend the clip's in and out points into the media, and every
 * frame between is the render's. Final Cut's own maps end on the asset's end
 * too, at whatever time that falls on. A clip running to the media's end can
 * have its out point (its sound's) up to a frame of its speed later: the map
 * holds the asset's end from there to it, past its last frame's start, so no
 * frame it shows changes, and no value is past the asset's end.
 */
function fcpTimeMap(item: FrameClip, local: number, assetFrames: number, fps: Fps): string[] {
  const { p, q } = item.speed;
  // 2q × the source position at local time 0: never below zero, by `local`.
  const from = 2 * item.phase + 1 - 2 * local * p;
  const point = (time: string, value: string) => `  <timept time="${time}" value="${value}" interp="linear"/>`;
  const out = local + item.soundFrames;
  // The line reaches the asset's end at local time (2q·assetFrames − from) / 2p.
  const reach = 2 * q * assetFrames - from;
  const points = [point("0s", fcpSourceTime(from, 2 * q, fps))];
  if (reach <= 0) {
    // Media shorter than a frame of its speed: the line alone.
    points.push(point(fcpFrames(out, fps), fcpSourceTime(from + 2 * out * p, 2 * q, fps)));
  } else {
    points.push(point(fcpSourceTime(reach, 2 * p, fps), fcpFrames(assetFrames, fps)));
    if (reach < 2 * p * out) points.push(point(fcpFrames(out, fps), fcpFrames(assetFrames, fps)));
  }
  return ["<timeMap>", ...points, "</timeMap>"];
}

/**
 * `tag` (an element's opening tag, without its end) with its `name`
 * attribute set to `value`, added at its end if it has none. The writers
 * escape every value, so a `"` only ever closes one.
 */
function withAttribute(tag: string, name: "offset" | "duration" | "start" | "audioStart" | "audioDuration" | "srcEnable", value: string): string {
  const key = ` ${name}="`;
  const at = tag.indexOf(key);
  if (at < 0) return `${tag}${key}${value}"`;
  const from = at + key.length;
  return tag.slice(0, from) + value + tag.slice(tag.indexOf('"', from));
}

/** Each marker's frame (as {@link markerFrame}) by the spine element it's in, in order. */
function markersByItem(spine: readonly FrameItem[], markers: readonly NleMarker[], fps: Fps): Map<number, Array<{ frame: number; name: string }>> {
  const byItem = new Map<number, Array<{ frame: number; name: string }>>();
  const frames = spineFrames(spine);
  if (frames === 0) return byItem;
  for (const marker of markers) {
    const frame = markerFrame(marker.start, fps, frames);
    const i = itemAt(spine, frame);
    const list = byItem.get(i);
    if (list) list.push({ frame, name: marker.name });
    else byItem.set(i, [{ frame, name: marker.name }]);
  }
  return byItem;
}

/** The asset an FCPXML document's clips play: its frames (as its `duration` says), and whether it has sound. */
export interface FcpAsset {
  frames: number;
  withAudio: boolean;
}

/**
 * Place, retime and mark an FCPXML document written from `spine` (one
 * primary spine of asset-clips and gaps, in its order: a "hold" an
 * asset-clip of its own) of `asset`. A clip with holds after it plays its
 * sound on under them (a split edit: `audioStart`, `audioDuration`); each
 * hold is its source frame, its picture alone (`srcEnable`).
 */
export function addFcpxmlExtras(xml: string, spine: readonly FrameItem[], markers: readonly NleMarker[], fps: Fps, asset: FcpAsset): string {
  const tags = [...xml.matchAll(/<(asset-clip|gap)\b[^>]*?\/>/g)];
  if (tags.length !== spine.length) return xml;
  const marked = markersByItem(spine, markers, fps);
  let out = "";
  let last = 0;
  tags.forEach((m, i) => {
    const item = spine[i];
    const tag = m[0];
    const index = m.index ?? 0;
    // The tag's own line's indent (none when something else is ahead of it there).
    const lead = xml.slice(xml.lastIndexOf("\n", index) + 1, index);
    const indent = /^[ \t]*$/.test(lead) && xml.lastIndexOf("\n", index) >= 0 ? lead : "";
    const children: string[] = [];
    let open = withAttribute(withAttribute(tag.slice(0, -2), "offset", fcpFrames(item.at, fps)), "duration", fcpFrames(item.frames, fps));
    // Where the element's own clock starts, in frames: a clip's `start` (its first source frame at its speed), a hold's
    // its frame, a gap's 0.
    let local = 0;
    if (item.kind === "clip") {
      const { p, q } = item.speed;
      local = p === q ? item.sourceIn : retimedStart(item);
      open = withAttribute(open, "start", fcpFrames(local, fps));
      if (asset.withAudio && item.soundFrames > item.frames) {
        open = withAttribute(withAttribute(open, "audioStart", fcpFrames(local, fps)), "audioDuration", fcpFrames(item.soundFrames, fps));
      }
      if (p !== q) children.push(...fcpTimeMap(item, local, asset.frames, fps));
    } else if (item.kind === "hold") {
      local = item.source;
      open = withAttribute(withAttribute(open, "start", fcpFrames(local, fps)), "srcEnable", "video");
    }
    // Each marker in the element its frame is in, on that element's own clock.
    for (const marker of marked.get(i) ?? []) {
      children.push(
        `<chapter-marker start="${fcpFrames(local + marker.frame - item.at, fps)}" duration="${fcpFrames(1, fps)}" value="${escapeXml(marker.name)}" posterOffset="0s"/>`
      );
    }
    out += xml.slice(last, index);
    out += children.length === 0 ? `${open}/>` : `${open}>\n${children.map((c) => `${indent}  ${c}`).join("\n")}\n${indent}</${m[1]}>`;
    last = index + tag.length;
  });
  out += xml.slice(last);
  // The sequence is as long as everything on it.
  return out.replace(/<sequence\b[^>]*>/, (open) => withAttribute(open, "duration", fcpFrames(spineFrames(spine), fps)));
}

/**
 * Place, retime and mark an FCP7 XML (xmeml) document written from `spine`
 * (with "stepped" sampling): a video track's clipitems are its clips and
 * holds in order — a clip's picture, then each hold a frame of its own at
 * 1× — and an audio track's are its clips, each its sound over its whole
 * place. Each clip's items on every track (its picture, its sound's
 * channels) are linked to one another, a hold to nothing else
 * ({@link relinkXmeml}).
 */
export function addXmemlExtras(xml: string, spine: readonly FrameItem[], markers: readonly NleMarker[], fps: Fps): string {
  const pictures = spine.filter((item) => item.kind !== "gap");
  const sounds = spine.filter((item) => item.kind === "clip");
  const placed: XmemlTrack[] = [];
  let out = xml.replace(/<track>[\s\S]*?<\/track>/g, (track) => {
    const video = /<clipitem id="clipitem-video-/.test(track);
    const items = video ? pictures : sounds;
    const ids: XmemlTrack["items"] = [];
    placed.push({ video, items: ids });
    let k = 0;
    let clips = 0;
    return track.replace(/<clipitem id="([^"]*)">[\s\S]*?<\/clipitem>/g, (whole, id: string) => {
      const clip = items[k++];
      ids.push({ id, clip: clip?.kind === "clip" ? ++clips : null });
      if (!clip) return whole;
      // Each first one in the clipitem is its own (its <file> follows them).
      const place = (frames: number, sourceIn: number, sourceFrames: number) =>
        whole
          .replace(/<duration>\d+<\/duration>/, `<duration>${frames}</duration>`)
          .replace(/<start>\d+<\/start>/, `<start>${clip.at}</start>`)
          .replace(/<end>\d+<\/end>/, `<end>${clip.at + frames}</end>`)
          .replace(/<in>\d+<\/in>/, `<in>${sourceIn}</in>`)
          .replace(/<out>\d+<\/out>/, `<out>${sourceIn + sourceFrames}</out>`);
      if (clip.kind === "hold") return place(1, clip.source, 1);
      const item = video ? place(clip.frames, clip.sourceIn, clip.sourceFrames) : place(clip.soundFrames, clip.sourceIn, clip.soundSourceFrames);
      const { p, q } = clip.speed;
      if (p === q) return item;
      const indent = /\n([ \t]*)<\/clipitem>$/.exec(item)?.[1] ?? "";
      const pad = `${indent}  `;
      const effect = [
        "<filter>",
        "  <effect>",
        "    <name>Time Remap</name>",
        "    <effectid>timeremap</effectid>",
        "    <effectcategory>motion</effectcategory>",
        "    <effecttype>motion</effecttype>",
        "    <mediatype>video</mediatype>",
        ...xmemlParameter("variablespeed", "0"),
        ...xmemlParameter("speed", String(Number(((p / q) * 100).toFixed(2)))),
        ...xmemlParameter("reverse", "FALSE"),
        ...xmemlParameter("frameblending", "FALSE"),
        "  </effect>",
        "</filter>",
      ];
      return item.replace(/\n([ \t]*)<\/clipitem>$/, `\n${effect.map((l) => pad + l).join("\n")}\n$1</clipitem>`);
    });
  });
  out = relinkXmeml(out, placed);
  const total = spineFrames(spine);
  // The sequence is as long as everything on it: its own <duration> and <out>, ahead of its media.
  const media = out.indexOf("<media>");
  if (media >= 0) {
    const head = out
      .slice(0, media)
      .replace(/<duration>\d+<\/duration>/, `<duration>${total}</duration>`)
      .replace(/<out>\d+<\/out>/, `<out>${total}</out>`);
    out = head + out.slice(media);
  }
  if (markers.length > 0) {
    const block = markers
      .map((m) => `    <marker>\n      <comment/>\n      <name>${escapeXml(m.name)}</name>\n      <in>${markerFrame(m.start, fps, total)}</in>\n      <out>-1</out>\n    </marker>`)
      .join("\n");
    out = out.replace(/(\n[ \t]*)<\/sequence>/, `\n${block}$1</sequence>`);
  }
  return out;
}

/** An xmeml track's clipitems, in order: each one's id and the clip it's of (counted from 1; null for a hold). */
interface XmemlTrack {
  video: boolean;
  items: { id: string; clip: number | null }[];
}

/**
 * Each clipitem's links, as Final Cut 7 and Premiere write them: one to each
 * item of the same clip on every track (its picture, its sound's channels:
 * stereo as two mono tracks), itself included, each by its media type, its
 * track's place among that type's (from 1) and its own place in its track
 * (from 1), the sound's in group 1. A hold links to itself alone. (The
 * writer linked a clip's picture to its first channel only, the second
 * channel to itself, and numbered items by their place among all the
 * tracks' clips.)
 */
function relinkXmeml(xml: string, tracks: readonly XmemlTrack[]): string {
  type Member = { id: string; video: boolean; track: number; index: number };
  const byClip = new Map<number, Member[]>();
  const own = new Map<string, { member: Member; clip: number | null }>();
  const counts = { video: 0, audio: 0 };
  for (const t of tracks) {
    const track = t.video ? ++counts.video : ++counts.audio;
    t.items.forEach(({ id, clip }, k) => {
      const member = { id, video: t.video, track, index: k + 1 };
      own.set(id, { member, clip });
      if (clip !== null) byClip.set(clip, [...(byClip.get(clip) ?? []), member]);
    });
  }
  return xml.replace(/<clipitem id="([^"]*)">[\s\S]*?<\/clipitem>/g, (whole, id: string) => {
    const entry = own.get(id);
    const first = /\n([ \t]*)<link>/.exec(whole);
    if (!entry || !first) return whole;
    const indent = first[1];
    const members = entry.clip === null ? [entry.member] : (byClip.get(entry.clip) ?? [entry.member]);
    const links = members
      .map((m) =>
        [
          "<link>",
          `  <linkclipref>${m.id}</linkclipref>`,
          `  <mediatype>${m.video ? "video" : "audio"}</mediatype>`,
          `  <trackindex>${m.track}</trackindex>`,
          `  <clipindex>${m.index}</clipindex>`,
          ...(m.video ? [] : ["  <groupindex>1</groupindex>"]),
          "</link>",
        ]
          .map((line) => indent + line)
          .join("\n")
      )
      .join("\n");
    const stripped = whole.replace(/\n[ \t]*<link>[\s\S]*?<\/link>/g, "");
    return stripped.slice(0, first.index) + "\n" + links + stripped.slice(first.index);
  });
}

function xmemlParameter(id: string, value: string): string[] {
  return [
    '    <parameter authoringApp="PremierePro">',
    `      <parameterid>${id}</parameterid>`,
    `      <name>${id}</name>`,
    `      <value>${value}</value>`,
    "    </parameter>",
  ];
}
