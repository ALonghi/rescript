/**
 * What an editor opening one of the XML interchange files shows on each
 * frame, by its own sampling, so a test can hold a file against the render
 * frame for frame without the editor (as ./blenderRetiming.ts does for
 * Blender):
 *
 * - Final Cut Pro (FCPXML): an asset-clip's frame j is at local time
 *   `start` + j frames; its `timeMap` (linear between its points, holding
 *   before the first and after the last) takes that to a source time, and
 *   FCP shows the source frame at or before it — `frameSampling`'s default,
 *   "floor". Exact rationals throughout, as FCP's times are.
 * - Premiere (FCP7 XML): a clipitem's frame j is source frame `in` + j; under
 *   Time Remap at speed s, the frame at or before the source time at the
 *   frame's start, `in` + ⌊j·s⌋ (its frame sampling).
 * - Resolve (FCP7 XML): the same stepping, the nearest frame (its "Nearest"
 *   retime process): `in` + ⌊j·s + ½⌋.
 */

/** A non-negative rational, exactly. */
interface Q {
  n: bigint;
  d: bigint;
}

const q = (n: bigint, d: bigint = BigInt(1)): Q => ({ n, d });

/** An FCPXML time ("0s", "38/25s", "3s") as a rational number of seconds. */
function fcpSeconds(text: string): Q {
  const [n, d = "1"] = text.endsWith("s") ? text.slice(0, -1).split("/") : [];
  if (!n || !/^\d+$/.test(n) || !/^\d+$/.test(d)) throw new Error(`not an FCPXML time: ${text}`);
  return q(BigInt(n), BigInt(d));
}

const add = (a: Q, b: Q): Q => q(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a: Q, b: Q): Q => q(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a: Q, b: Q): Q => q(a.n * b.n, a.d * b.d);
const div = (a: Q, b: Q): Q => q(a.n * b.d, a.d * b.n);
const less = (a: Q, b: Q): boolean => a.n * b.d < b.n * a.d;

/** ⌊a⌋ (of any sign). */
function floorQ(a: Q): number {
  const n = a.d < 0 ? -a.n : a.n;
  const d = a.d < 0 ? -a.d : a.d;
  const f = n / d;
  return Number(n < 0 && f * d !== n ? f - BigInt(1) : f);
}

/** Attribute `name`'s value in opening tag `tag` (the writers escape a `"` in a value). */
function attribute(tag: string, name: string): string | null {
  const key = ` ${name}="`;
  const at = tag.indexOf(key);
  return at < 0 ? null : tag.slice(at + key.length, tag.indexOf('"', at + key.length));
}

/** A clip as FCP lays it out: from timeline frame `at`, `frames` long, showing `shown[j]` on its frame j. */
export interface FcpClip {
  at: number;
  frames: number;
  shown: number[];
}

/**
 * Each asset-clip of an FCPXML document's spine (`fps` its frame rate), with
 * the source frame FCP shows on each of its frames.
 */
export function fcpClipFrames(xml: string, fps: { num: number; den: number }): FcpClip[] {
  const rate = q(BigInt(fps.num), BigInt(fps.den));
  const frameOf = (seconds: Q) => floorQ(mul(seconds, rate));
  const out: FcpClip[] = [];
  for (const m of xml.matchAll(/<asset-clip\b[^>]*?(\/>|>([\s\S]*?)<\/asset-clip>)/g)) {
    const open = m[0].slice(0, m[0].indexOf(">") + 1);
    const offset = fcpSeconds(attribute(open, "offset") ?? "0s");
    const duration = fcpSeconds(attribute(open, "duration") ?? "0s");
    const start = fcpSeconds(attribute(open, "start") ?? "0s");
    const points = [...(m[2] ?? "").matchAll(/<timept time="([^"]*)" value="([^"]*)"/g)].map((p) => ({ time: fcpSeconds(p[1]), value: fcpSeconds(p[2]) }));
    const source = (local: Q): Q => {
      if (points.length === 0) return local;
      if (!less(points[0].time, local)) return points[0].value;
      for (let k = 1; k < points.length; k++) {
        const a = points[k - 1];
        const b = points[k];
        if (less(b.time, local)) continue;
        return add(a.value, div(mul(sub(local, a.time), sub(b.value, a.value)), sub(b.time, a.time)));
      }
      return points[points.length - 1].value;
    };
    const frames = frameOf(duration);
    const shown = Array.from({ length: frames }, (_, j) => frameOf(source(add(start, q(BigInt(j) * BigInt(fps.den), BigInt(fps.num))))));
    out.push({ at: frameOf(offset), frames, shown });
  }
  return out;
}

/** A video clipitem of an FCP7 XML document: where it plays, its source frames and its Time Remap speed (1 for none). */
export interface XmemlClip {
  start: number;
  end: number;
  in: number;
  out: number;
  /** As written: percent over 100, a rational. */
  speed: Q;
}

/** Each clipitem of an FCP7 XML document's first video track (its first track), in order. */
export function xmemlVideoClips(xml: string): XmemlClip[] {
  const video = /<track>[\s\S]*?<\/track>/.exec(xml)?.[0] ?? "";
  return [...video.matchAll(/<clipitem id="[^"]*">([\s\S]*?)<\/clipitem>/g)].map((m) => {
    // Each first one in the clipitem is its own (its <file> follows them).
    const field = (tag: string) => Number(m[1].slice(m[1].indexOf(`<${tag}>`) + tag.length + 2, m[1].indexOf(`</${tag}>`)));
    const percent = /<parameterid>speed<\/parameterid>\s*<name>speed<\/name>\s*<value>([\d.]+)<\/value>/.exec(m[1])?.[1] ?? "100";
    const [whole, fraction = ""] = percent.split(".");
    const scale = BigInt(10) ** BigInt(fraction.length);
    return { start: field("start"), end: field("end"), in: field("in"), out: field("out"), speed: q(BigInt(whole + fraction), BigInt(100) * scale) };
  });
}

/**
 * What's wrong with an FCP7 XML document's links (none: an empty list). Each clipitem links itself and every item of
 * the same clip on the other tracks (a hold, named "(held)", itself alone), each link naming where its item really
 * is: its media type, its track among that type's and its place in the track, from 1.
 */
export function xmemlLinkProblems(xml: string): string[] {
  const where = new Map<string, string>();
  const items: { id: string; held: boolean; links: { ref: string; at: string }[] }[] = [];
  const counts: Record<string, number> = { video: 0, audio: 0 };
  for (const track of xml.match(/<track>[\s\S]*?<\/track>/g) ?? []) {
    const clipitems = [...track.matchAll(/<clipitem id="([^"]*)">([\s\S]*?)<\/clipitem>/g)];
    if (clipitems.length === 0) continue;
    const type = clipitems[0][1].startsWith("clipitem-video-") ? "video" : "audio";
    const n = ++counts[type];
    clipitems.forEach((m, k) => {
      where.set(m[1], `${type} ${n} ${k + 1}`);
      const links = [...m[2].matchAll(/<link>\s*<linkclipref>([^<]+)<\/linkclipref>\s*<mediatype>(\w+)<\/mediatype>\s*<trackindex>(\d+)<\/trackindex>\s*<clipindex>(\d+)<\/clipindex>/g)];
      items.push({ id: m[1], held: /<name>[^<]*\(held\)<\/name>/.test(m[2]), links: links.map((l) => ({ ref: l[1], at: `${l[2]} ${l[3]} ${l[4]}` })) });
    });
  }
  const tracks = counts.video + counts.audio;
  const linked = new Map(items.map((i) => [i.id, new Set(i.links.map((l) => l.ref))]));
  const problems: string[] = [];
  for (const item of items) {
    for (const l of item.links) if (where.get(l.ref) !== l.at) problems.push(`${item.id}: its link to ${l.ref} says ${l.at}, it's at ${where.get(l.ref)}`);
    if (!linked.get(item.id)!.has(item.id)) problems.push(`${item.id}: no link to itself`);
    const want = item.held ? 1 : tracks;
    if (item.links.length !== want) problems.push(`${item.id}: ${item.links.length} links, not ${want}`);
    for (const l of item.links) if (!linked.get(l.ref)?.has(item.id)) problems.push(`${item.id} links ${l.ref}, not back`);
  }
  return problems;
}

/** Each clipitem of an FCP7 XML document's audio tracks, in order: its `start`, `end`, `in` and `out`. */
export function xmemlSoundClips(xml: string): Array<[number, number, number, number]> {
  return [...xml.matchAll(/<clipitem id="clipitem-audio-\d+">([\s\S]*?)<\/clipitem>/g)].map((m) => {
    // Each first one in the clipitem is its own (its <file> follows them).
    const field = (tag: string) => Number(m[1].slice(m[1].indexOf(`<${tag}>`) + tag.length + 2, m[1].indexOf(`</${tag}>`)));
    return [field("start"), field("end"), field("in"), field("out")];
  });
}

/** The source frame `clip` shows on its frame j: Premiere's (`"floor"`) or Resolve's (`"nearest"`). */
export function xmemlFrame(clip: XmemlClip, j: number, sampling: "floor" | "nearest"): number {
  const at = mul(q(BigInt(j)), clip.speed);
  return clip.in + floorQ(sampling === "floor" ? at : add(at, q(BigInt(1), BigInt(2))));
}
