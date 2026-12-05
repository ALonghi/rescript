/**
 * Build a Blender (5.2+) Video Sequencer project from the editor's keep
 * ranges by patching the vendored scaffold (assets/blend/scaffold.blend).
 *
 * The scaffold is Blender's Video Editing startup file with one movie strip
 * and one sound strip (see scripts/generate-blend-scaffold.py). Each strip of
 * the plan gets a clone of one of those, linked to the original media by name
 * relative to the .blend (`//<file name>`), so the project must sit next to
 * the source.
 *
 * The timeline is the rendered export's (./blendPlan.ts): every frame the
 * render shows, a pause holding the frame next to it, a clip at another speed
 * retimed by retiming keys (its sound too, its pitch kept), the scene exactly
 * as long as the render, and the edit's markers as the scene's timeline
 * markers.
 */

import { BlendFile, StructView, truncateUtf8, type BlendBlock } from "./blendFile";
import { audioOnlyRate, BLENDER_MAX_FRAME, blendMarkerFrames, planBlend, type BlendStripPlan, type BlendStripRole } from "./blendPlan";
import type { FrameRate, HeldRange } from "../exportArgs";
import type { NleMarker } from "../interchange/nleExtras";

const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
const SCAFFOLD_URL = `${BASE_PATH}/vendor/blend/scaffold.blend`;

/** Must match scripts/generate-blend-scaffold.py */
const MOVIE_STRIP = "SQRESCRIPT_V";
const SOUND_STRIP = "SQRESCRIPT_A";
const VIDEO_CHANNEL = 2;
const AUDIO_CHANNEL = 1;

/** DNA `SEQ_SHOW_RETIMING`: a strip's retiming keys drawn, as Blender sets it on every strip it retimes. */
const SEQ_SHOW_RETIMING = 1 << 19;
/** DNA `SEQ_CACHE_STORE_RAW`: the sequencer's source image cache (see `noSourceCache` in ./blendPlan.ts). */
const SEQ_CACHE_STORE_RAW = 1 << 0;

/** Pointer fields that link strips together rather than to data they own. */
const LINK_POINTERS = new Set(["next", "prev", "seq1", "seq2", "seq3"]);

export interface BlendExportInput {
  /**
   * The ranges in play order, at their speed (lib/sequence.ts `exportRanges`);
   * a pause held around one holds its frame here too (lib/insertions.ts).
   */
  keepRanges: HeldRange[];
  /** Markers on the edited timeline (seconds), in order. */
  markers?: readonly NleMarker[];
  /** Original media duration in seconds: the container's, its sound's. */
  duration: number;
  /** Where its picture ends, in seconds (lib/pictureEnd.ts); its duration when absent or null. */
  pictureEnd?: number | null;
  mediaFileName: string;
  /** The source video's frame rate; ignored without video. */
  frameRate: FrameRate;
  withVideo: boolean;
  withAudio: boolean;
  width: number;
  height: number;
}

/** Blender stores fps as an integer rate over a float base. */
export function blenderFps(rate: FrameRate): { fps: number; base: number } {
  const fps = Math.max(1, Math.min(32767, Math.round(rate.num / rate.den)));
  return { fps, base: (fps * rate.den) / rate.num };
}

let scaffoldPromise: Promise<ArrayBuffer> | null = null;

async function loadScaffold(): Promise<ArrayBuffer> {
  if (!scaffoldPromise) {
    scaffoldPromise = fetch(SCAFFOLD_URL)
      .then((r) => {
        if (!r.ok) throw new Error("Could not load the Blender export template.");
        return r.arrayBuffer();
      })
      .catch((err) => {
        scaffoldPromise = null;
        throw err;
      });
  }
  return scaffoldPromise;
}

class Patcher {
  private readonly byAddress: Map<bigint, BlendBlock>;
  private nextAddress: bigint;

  constructor(readonly file: BlendFile) {
    this.byAddress = file.byAddress();
    let max = BigInt(0);
    for (const a of this.byAddress.keys()) if (a > max) max = a;
    this.nextAddress = max + BigInt(0x1000);
  }

  view(type: string, block: BlendBlock) {
    return new StructView(this.file.sdna, type, block);
  }

  private pointerAt(block: BlendBlock, offset: number): bigint {
    return new DataView(block.data.buffer, block.data.byteOffset).getBigUint64(offset, true);
  }

  private setPointerAt(block: BlendBlock, offset: number, value: bigint) {
    new DataView(block.data.buffer, block.data.byteOffset).setBigUint64(offset, value, true);
  }

  /** Pointer slots of `block` that point at DATA it owns (or at nothing saved). */
  private *ownedPointers(block: BlendBlock) {
    const type = this.file.typeOf(block);
    const size = this.file.sdna.sizeOf(type);
    for (let i = 0; i < block.nr; i++) {
      for (const p of this.file.sdna.pointers(type, i * size)) {
        if (LINK_POINTERS.has(p.name)) continue;
        const value = this.pointerAt(block, p.offset);
        if (value === BigInt(0)) continue;
        if (p.owner === "ListBase") {
          throw new Error(`Blender scaffold strip has a non-empty list (${type})`);
        }
        const target = this.byAddress.get(value);
        if (target && target.code !== "DATA") continue; // shared ID datablock
        yield { offset: p.offset, target };
      }
    }
  }

  /** The block and every DATA block it owns, transitively. */
  ownedClosure(block: BlendBlock, into = new Set<BlendBlock>()): Set<BlendBlock> {
    into.add(block);
    for (const { target } of this.ownedPointers(block)) {
      if (target && !into.has(target)) this.ownedClosure(target, into);
    }
    return into;
  }

  /** Deep-copy a block and the DATA it owns under fresh addresses. */
  clone(block: BlendBlock, out: BlendBlock[]): BlendBlock {
    const copy: BlendBlock = { ...block, data: block.data.slice(), old: this.allocate() };
    out.push(copy);
    this.byAddress.set(copy.old, copy);
    for (const { offset, target } of this.ownedPointers(block)) {
      // Unsaved runtime pointers have no block; Blender expects them cleared.
      this.setPointerAt(copy, offset, target ? this.clone(target, out).old : BigInt(0));
    }
    return copy;
  }

  /** A new zeroed DATA block holding `nr` of struct `type`, appended to `out`. */
  add(type: string, nr: number, out: BlendBlock[]): BlendBlock {
    const sdna = this.file.sdna.structNames.indexOf(type);
    if (sdna < 0) throw new Error(`Blender scaffold has no ${type}`);
    const block: BlendBlock = { code: "DATA", sdna, old: this.allocate(), nr, data: new Uint8Array(this.file.sdna.sizeOf(type) * nr) };
    out.push(block);
    this.byAddress.set(block.old, block);
    return block;
  }

  /** The block saved at `address` (scaffold or clone). */
  block(address: bigint): BlendBlock {
    const b = this.byAddress.get(address);
    if (!b) throw new Error("Dangling pointer in Blender scaffold");
    return b;
  }

  private allocate(): bigint {
    this.nextAddress += BigInt(0x10);
    return this.nextAddress;
  }
}

/** A strip's name: the file's, the clip's number, its role, and which of those it is in the clip after the first. */
function stripName(fileName: string, clip: number, role: BlendStripRole, nth: number): string {
  const suffix = ` ${clip + 1}${role === "video" ? "" : ` ${role}`}${nth > 1 ? ` (${nth})` : ""}`;
  // Sequence.name is char[64] and carries the 2-byte "SQ" ID-style prefix.
  return truncateUtf8(fileName, 63 - 2 - suffix.length) + suffix;
}

export async function writeBlendProject(input: BlendExportInput): Promise<Blob> {
  const { keepRanges, duration, mediaFileName, withVideo, withAudio, width, height } = input;
  if (keepRanges.length === 0) {
    throw new Error("Everything has been deleted — nothing to export.");
  }
  if (!withVideo && !withAudio) {
    throw new Error("Nothing to put on the timeline.");
  }

  const file = new BlendFile(await loadScaffold());
  const patcher = new Patcher(file);
  const findStrip = (name: string) => {
    const block = file.blocks.find(
      (b) =>
        b.code === "DATA" &&
        file.typeOf(b) === "Sequence" &&
        patcher.view("Sequence", b).getString("name") === name
    );
    if (!block) throw new Error(`Blender scaffold is missing ${name}`);
    return block;
  };
  const movieTemplate = findStrip(MOVIE_STRIP);
  const soundTemplate = findStrip(SOUND_STRIP);
  const scene = file.blocks.find((b) => b.code === "SC");
  const sound = file.blocks.find((b) => b.code === "SO");
  const editing = file.blocks.find((b) => b.code === "DATA" && file.typeOf(b) === "Editing");
  if (!scene || !sound || !editing) throw new Error("Unexpected Blender scaffold");

  const rate = withVideo ? input.frameRate : audioOnlyRate(keepRanges, duration);
  const fps = rate.num / rate.den;
  const plan = planBlend(keepRanges, rate, { duration, pictureEnd: input.pictureEnd }, { video: withVideo, audio: withAudio });
  if (plan.frames > BLENDER_MAX_FRAME) {
    throw new Error(`This edit is too long for a Blender scene at ${Math.round(fps * 1000) / 1000} fps (Blender's timeline ends at frame ${BLENDER_MAX_FRAME}).`);
  }
  const linkedPath = `//${mediaFileName}`;

  const created: BlendBlock[] = [];
  const strips: BlendBlock[] = [];
  const named = new Map<string, number>();
  const addStrip = (p: BlendStripPlan) => {
    const block = patcher.clone(p.role === "audio" ? soundTemplate : movieTemplate, created);
    strips.push(block);
    const s = patcher.view("Sequence", block);
    const nth = (named.get(`${p.clip} ${p.role}`) ?? 0) + 1;
    named.set(`${p.clip} ${p.role}`, nth);
    s.setString("name", `SQ${stripName(mediaFileName, p.clip, p.role, nth)}`);
    s.setInt("len", p.len);
    s.setInt("anim_startofs", p.animStartofs);
    s.setInt("anim_endofs", p.animEndofs);
    s.setFloat("start", p.start);
    s.setFloat("startofs", p.startofs);
    s.setFloat("endofs", p.endofs);
    s.setInt("startdisp", p.left);
    s.setInt("enddisp", p.right);
    s.setInt("machine", p.role === "audio" ? AUDIO_CHANNEL : VIDEO_CHANNEL);
    if (p.keys.length > 0) {
      const keys = patcher.add("SeqRetimingHandle", p.keys.length, created);
      p.keys.forEach((key, i) => {
        const k = new StructView(file.sdna, "SeqRetimingHandle", keys, i);
        k.setDouble("strip_frame_index", key.frame);
        k.setFloat("retiming_factor", key.factor);
      });
      s.setPointer("retiming_handles", keys.old);
      s.setInt("retiming_handle_num", p.keys.length);
      s.setInt("flag", s.getInt("flag") | SEQ_SHOW_RETIMING);
    }
    // Media sits next to the .blend; also clears the scaffold's temp folder.
    const strip = patcher.view("Strip", patcher.block(s.getPointer("strip")));
    strip.setString("dir", "//");
    if (p.role !== "audio") {
      s.setFloat("media_playback_rate", fps);
      const elem = patcher.view("StripElem", patcher.block(strip.getPointer("stripdata")));
      elem.setString("name", mediaFileName);
      elem.setInt("orig_width", width);
      elem.setInt("orig_height", height);
      elem.setFloat("orig_fps", fps);
    } else {
      s.setFloat("sound_offset", p.soundOffset);
    }
  };
  plan.strips.forEach(addStrip);

  if (strips.length === 0) {
    throw new Error("Everything has been deleted — nothing to export.");
  }
  strips.forEach((block, i) => {
    const s = patcher.view("Sequence", block);
    s.setPointer("prev", i > 0 ? strips[i - 1].old : BigInt(0));
    s.setPointer("next", i + 1 < strips.length ? strips[i + 1].old : BigInt(0));
  });
  const ed = patcher.view("Editing", editing);
  ed.setPointer("seqbase.first", strips[0].old);
  ed.setPointer("seqbase.last", strips[strips.length - 1].old);
  ed.setPointer("act_seq", BigInt(0));
  if (plan.noSourceCache) ed.setInt("cache_flag", ed.getInt("cache_flag") & ~SEQ_CACHE_STORE_RAW);

  // The template's file browsers remember the folder the scaffold was made in.
  for (const b of file.blocks) {
    if (b.code === "DATA" && file.typeOf(b) === "FileSelectParams") {
      patcher.view("FileSelectParams", b).setString("dir", "");
    }
  }

  const sc = patcher.view("Scene", scene);
  const { fps: rateInt, base } = blenderFps(rate);
  sc.setShort("r.frs_sec", rateInt);
  sc.setFloat("r.frs_sec_base", base);
  if (withVideo) {
    sc.setInt("r.xsch", width);
    sc.setInt("r.ysch", height);
  }
  sc.setInt("r.sfra", 1);
  sc.setInt("r.efra", plan.frames);

  // The edit's markers as the scene's timeline markers.
  if (sc.getPointer("markers.first") !== BigInt(0)) throw new Error("Unexpected Blender scaffold");
  const markers = blendMarkerFrames(input.markers ?? [], rate, plan.frames).map(({ frame, name }) => {
    const block = patcher.add("TimeMarker", 1, created);
    const m = patcher.view("TimeMarker", block);
    m.setInt("frame", frame);
    m.setString("name", truncateUtf8(name, 63));
    return block;
  });
  markers.forEach((block, i) => {
    const m = patcher.view("TimeMarker", block);
    m.setPointer("prev", i > 0 ? markers[i - 1].old : BigInt(0));
    m.setPointer("next", i + 1 < markers.length ? markers[i + 1].old : BigInt(0));
  });
  sc.setPointer("markers.first", markers.length > 0 ? markers[0].old : BigInt(0));
  sc.setPointer("markers.last", markers.length > 0 ? markers[markers.length - 1].old : BigInt(0));

  const removed = new Set<BlendBlock>([
    ...patcher.ownedClosure(movieTemplate),
    ...patcher.ownedClosure(soundTemplate),
  ]);
  if (withAudio) {
    const snd = patcher.view("bSound", sound);
    snd.setString("name", linkedPath);
    snd.setString("id.name", `SO${truncateUtf8(mediaFileName, 255)}`);
  } else {
    // Drop the unused sound datablock along with the DATA blocks it owns.
    const at = file.blocks.indexOf(sound);
    removed.add(sound);
    for (let i = at + 1; i < file.blocks.length && file.blocks[i].code === "DATA"; i++) {
      removed.add(file.blocks[i]);
    }
  }

  // Clones go where the template strips were: inside the scene's DATA run.
  const blocks: BlendBlock[] = [];
  for (const b of file.blocks) {
    if (b === movieTemplate) blocks.push(...created);
    if (!removed.has(b)) blocks.push(b);
  }
  file.blocks = blocks;
  return file.serialize();
}
