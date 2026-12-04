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
 *   retimed clip has a `<timeMap>` from its own (local) time to the media's,
 *   linear at its rate, and its `start` in local time; markers are
 *   `<chapter-marker>`s inside the clip or gap they fall in, at its local
 *   time there.
 * - FCP7 XML (Premiere, Resolve): every clipitem's `start`–`end` on the grid
 *   and its source frames `in`–`out`; a retimed one has Premiere's Time Remap
 *   effect (`timeremap`) at its speed in percent; markers are sequence
 *   `<marker>`s.
 *
 * Both writers render each element as a self-closing tag until it has
 * children, with attribute values escaped, so the elements are found by
 * plain matching (and the tests pin the shapes this relies on).
 */
import type { HeldRange } from "../exportArgs";
import { frameGrid, sourceFrameAt, TICKS_PER_SECOND } from "../frameGrid";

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

/** A spine element on the frame grid: the frame it starts on and how many it plays. */
export type FrameItem =
  | (Extract<SpineItem, { kind: "gap" }> & { at: number; frames: number })
  | (Extract<SpineItem, { kind: "clip" }> & {
      at: number;
      frames: number;
      /** First source frame it plays: the render's (lib/frameGrid.ts). */
      sourceIn: number;
      /** Source frames it plays: as many as it takes on the timeline at 1×, that many times its speed at another. */
      sourceFrames: number;
    });

/**
 * The spine of `ranges` on the frame grid at `fps` (lib/frameGrid.ts, the
 * render's): every element where the render plays it, each clip from the
 * source frame the render starts it on — so an editor opening the file shows
 * the render's frames there — and never past the media's last frame
 * (`mediaSeconds`). The writers are given these source spans; the extras put
 * each element where `at`/`frames` say. A pause is a gap, as long as the
 * render holds its frame. An element that rounds to no frames (a clip under
 * half a frame long, which the render shows no frame of) is left out.
 */
export function frameSpine(ranges: readonly HeldRange[], fps: Fps, mediaSeconds: number): FrameItem[] {
  const grid = frameGrid(ranges, fps, mediaSeconds);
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
      const sourceIn = sourceFrameAt(grid, s, 0);
      const span = timing.speed.p === timing.speed.q ? s.frames : Math.max(1, Math.round((s.frames * timing.speed.p) / timing.speed.q));
      out.push({
        kind: "clip",
        range,
        offset: at,
        length: seconds(timing.ticks),
        at: s.frame + s.lead,
        frames: s.frames,
        sourceIn,
        sourceFrames: Math.max(1, Math.min(span, grid.mediaFrames - sourceIn)),
      });
    }
    if (range.holdAfter) gap(at + seconds(timing.ticks), timing.afterMs / 1000, s.frame + s.lead + s.frames, s.hold);
  }
  return out;
}

/** The spine element frame `frame` is in (past the end: the last), and its index. */
function itemAt(spine: readonly FrameItem[], frame: number): number {
  const i = spine.findIndex((item) => frame < item.at + item.frames);
  return i < 0 ? spine.length - 1 : i;
}

/** Frames everything in `spine` plays for. */
function spineFrames(spine: readonly FrameItem[]): number {
  const last = spine[spine.length - 1];
  return last ? last.at + last.frames : 0;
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
  if (frames <= 0) return "0s";
  const num = frames * fps.den;
  const den = fps.num;
  const g = gcd(num, den);
  return den / g === 1 ? `${num / g}s` : `${num / g}/${den / g}s`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * `tag` (an element's opening tag) with its `name` attribute set to `value`.
 * The writers escape every value, so a `"` only ever closes one.
 */
function withAttribute(tag: string, name: "offset" | "duration" | "start", value: string): string {
  const key = ` ${name}="`;
  const at = tag.indexOf(key);
  if (at < 0) return tag;
  const from = at + key.length;
  return tag.slice(0, from) + value + tag.slice(tag.indexOf('"', from));
}

/**
 * Place, retime and mark an FCPXML document written from `spine` (one
 * primary spine of asset-clips and gaps, in its order). `mediaSeconds` is
 * the asset's length, which a time map covers.
 */
export function addFcpxmlExtras(xml: string, spine: readonly FrameItem[], markers: readonly NleMarker[], fps: Fps, mediaSeconds: number): string {
  const tags = [...xml.matchAll(/<(asset-clip|gap)\b[^>]*?\/>/g)];
  if (tags.length !== spine.length) return xml;
  let out = "";
  let last = 0;
  tags.forEach((m, i) => {
    const item = spine[i];
    const tag = m[0];
    const indent = /\n([ \t]*)$/.exec(xml.slice(0, m.index))?.[1] ?? "";
    const children: string[] = [];
    let open = withAttribute(withAttribute(tag.slice(0, -2), "offset", fcpFrames(item.at, fps)), "duration", fcpFrames(item.frames, fps));
    // Where the element's own clock starts, in frames: a clip's `start` (its first source frame at its speed), a gap's 0.
    let local = 0;
    if (item.kind === "clip") {
      const rate = item.range.rate ?? 1;
      local = Math.round(item.sourceIn / rate);
      open = withAttribute(open, "start", fcpFrames(local, fps));
      if (rate !== 1) {
        children.push(
          "<timeMap>",
          `  <timept time="0s" value="0s" interp="linear"/>`,
          `  <timept time="${fcpTime(mediaSeconds / rate, fps)}" value="${fcpTime(mediaSeconds, fps)}" interp="linear"/>`,
          "</timeMap>"
        );
      }
    }
    // Each marker on the frame its time rounds to, in the element that frame is in, on that element's own clock.
    for (const marker of markers) {
      const frame = Math.round((marker.start * fps.num) / fps.den);
      if (itemAt(spine, frame) !== i) continue;
      children.push(
        `<chapter-marker start="${fcpFrames(local + Math.max(0, frame - item.at), fps)}" duration="${fcpFrames(1, fps)}" value="${escapeXml(marker.name)}" posterOffset="0s"/>`
      );
    }
    out += xml.slice(last, m.index);
    out += children.length === 0 ? `${open}/>` : `${open}>\n${children.map((c) => `${indent}  ${c}`).join("\n")}\n${indent}</${m[1]}>`;
    last = (m.index ?? 0) + tag.length;
  });
  out += xml.slice(last);
  // The sequence is as long as everything on it.
  return out.replace(/<sequence\b[^>]*>/, (open) => withAttribute(open, "duration", fcpFrames(spineFrames(spine), fps)));
}

/**
 * Place, retime and mark an FCP7 XML (xmeml) document written from `spine`:
 * each track's clipitems are its clips in order.
 */
export function addXmemlExtras(xml: string, spine: readonly FrameItem[], markers: readonly NleMarker[], fps: Fps): string {
  const frames = (seconds: number) => Math.round((seconds * fps.num) / fps.den);
  const clips = spine.filter((item) => item.kind === "clip");
  let out = xml.replace(/<track>[\s\S]*?<\/track>/g, (track) => {
    let k = 0;
    return track.replace(/<clipitem id="[^"]*">[\s\S]*?<\/clipitem>/g, (whole) => {
      const clip = clips[k++];
      if (!clip) return whole;
      // Each first one in the clipitem is its own (its <file> follows them).
      const item = whole
        .replace(/<duration>\d+<\/duration>/, `<duration>${clip.frames}</duration>`)
        .replace(/<start>\d+<\/start>/, `<start>${clip.at}</start>`)
        .replace(/<end>\d+<\/end>/, `<end>${clip.at + clip.frames}</end>`)
        .replace(/<in>\d+<\/in>/, `<in>${clip.sourceIn}</in>`)
        .replace(/<out>\d+<\/out>/, `<out>${clip.sourceIn + clip.sourceFrames}</out>`);
      const rate = clip.range.rate ?? 1;
      if (rate === 1) return item;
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
        ...xmemlParameter("speed", String(Number((rate * 100).toFixed(2)))),
        ...xmemlParameter("reverse", "FALSE"),
        ...xmemlParameter("frameblending", "FALSE"),
        "  </effect>",
        "</filter>",
      ];
      return item.replace(/\n([ \t]*)<\/clipitem>$/, `\n${effect.map((l) => pad + l).join("\n")}\n$1</clipitem>`);
    });
  });
  // The sequence is as long as everything on it: its own <duration> and <out>, ahead of its media.
  const media = out.indexOf("<media>");
  if (media >= 0) {
    const total = spineFrames(spine);
    const head = out
      .slice(0, media)
      .replace(/<duration>\d+<\/duration>/, `<duration>${total}</duration>`)
      .replace(/<out>\d+<\/out>/, `<out>${total}</out>`);
    out = head + out.slice(media);
  }
  if (markers.length > 0) {
    const block = markers
      .map((m) => `    <marker>\n      <comment/>\n      <name>${escapeXml(m.name)}</name>\n      <in>${frames(m.start)}</in>\n      <out>-1</out>\n    </marker>`)
      .join("\n");
    out = out.replace(/(\n[ \t]*)<\/sequence>/, `\n${block}$1</sequence>`);
  }
  return out;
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
