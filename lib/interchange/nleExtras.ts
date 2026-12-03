/**
 * What @chatoctopus/timeline's FCPXML and FCP7 XML writers don't write —
 * speed and markers — added to their output. The writers are given each
 * clip's timeline length (so every clip and gap lands where it plays); this
 * then retimes the sped-up or slowed-down clips and puts the markers in:
 *
 * - FCPXML: a retimed clip has a `<timeMap>` from its own (local) time to
 *   the media's, linear at its rate, and its `start` in local time; markers
 *   are `<chapter-marker>`s inside the clip or gap they fall in, at its local
 *   time there.
 * - FCP7 XML (Premiere, Resolve): a retimed clipitem plays its source frames
 *   `in`–`out` over its timeline span, with Premiere's Time Remap effect
 *   (`timeremap`) at its speed in percent; markers are sequence `<marker>`s.
 *
 * Both writers render each element as a self-closing tag until it has
 * children, with attribute values escaped, so the elements are found by
 * plain matching (and the tests pin the shapes this relies on).
 */
import type { HeldRange } from "../exportArgs";

/** A marker on the edited timeline. */
export interface NleMarker {
  /** Edited seconds. */
  start: number;
  name: string;
}

/** One spine element as the writers emit them: a clip, or a gap (a pause). */
export type SpineItem = { kind: "clip"; range: HeldRange; offset: number; length: number } | { kind: "gap"; offset: number; length: number };

/** The ranges as the writers lay them out: gaps for holds, clips at their timeline length. */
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
  const frames = Math.max(0, Math.round((seconds * fps.num) / fps.den));
  if (frames === 0) return "0s";
  const num = frames * fps.den;
  const den = fps.num;
  const g = gcd(num, den);
  return den / g === 1 ? `${num / g}s` : `${num / g}/${den / g}s`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Retime and mark an FCPXML document written from `ranges` (one primary
 * spine of asset-clips and gaps, in the ranges' order). `mediaSeconds` is
 * the asset's length, which a time map covers.
 */
export function addFcpxmlExtras(xml: string, ranges: readonly HeldRange[], markers: readonly NleMarker[], fps: Fps, mediaSeconds: number): string {
  const spine = spineOf(ranges);
  const tags = [...xml.matchAll(/<(asset-clip|gap)\b[^>]*?\/>/g)];
  if (tags.length !== spine.length) return xml;
  let out = "";
  let last = 0;
  tags.forEach((m, i) => {
    const item = spine[i];
    const tag = m[0];
    const indent = /\n([ \t]*)$/.exec(xml.slice(0, m.index))?.[1] ?? "";
    const children: string[] = [];
    let open = tag.slice(0, -2);
    // Where the element's own clock starts: a clip's `start`, a gap's 0.
    let local = 0;
    if (item.kind === "clip") {
      const rate = item.range.rate ?? 1;
      local = item.range.start / rate;
      if (rate !== 1) {
        open = open.replace(/ start="[^"]*"/, ` start="${fcpTime(local, fps)}"`);
        children.push(
          "<timeMap>",
          `  <timept time="0s" value="0s" interp="linear"/>`,
          `  <timept time="${fcpTime(mediaSeconds / rate, fps)}" value="${fcpTime(mediaSeconds, fps)}" interp="linear"/>`,
          "</timeMap>"
        );
      }
    }
    for (const marker of markers) {
      const into = marker.start - item.offset;
      if (into < -1e-6 || into >= item.length - 1e-6) continue;
      children.push(
        `<chapter-marker start="${fcpTime(local + Math.max(0, into), fps)}" duration="${fcpTime(fps.den / fps.num, fps)}" value="${escapeXml(marker.name)}" posterOffset="0s"/>`
      );
    }
    out += xml.slice(last, m.index);
    out += children.length === 0 ? tag : `${open}>\n${children.map((c) => `${indent}  ${c}`).join("\n")}\n${indent}</${m[1]}>`;
    last = (m.index ?? 0) + tag.length;
  });
  return out + xml.slice(last);
}

/**
 * Retime and mark an FCP7 XML (xmeml) document written from `ranges`: each
 * track's clipitems are the ranges' clips in order.
 */
export function addXmemlExtras(xml: string, ranges: readonly HeldRange[], markers: readonly NleMarker[], fps: Fps): string {
  const frames = (seconds: number) => Math.round((seconds * fps.num) / fps.den);
  let out = xml.replace(/<track>[\s\S]*?<\/track>/g, (track) => {
    let k = 0;
    return track.replace(/<clipitem id="[^"]*">[\s\S]*?<\/clipitem>/g, (item) => {
      const range = ranges[k++];
      const rate = range?.rate ?? 1;
      if (!range || rate === 1) return item;
      const inFrame = Number(/<in>(\d+)<\/in>/.exec(item)?.[1] ?? 0);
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
      return item
        .replace(/<out>\d+<\/out>/, `<out>${inFrame + frames(range.end - range.start)}</out>`)
        .replace(/\n([ \t]*)<\/clipitem>$/, `\n${effect.map((l) => pad + l).join("\n")}\n$1</clipitem>`);
    });
  });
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
