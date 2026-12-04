/**
 * What Blender 5.2's Video Sequencer plays from a planned project
 * (lib/blend/blendPlan.ts), by Blender's own arithmetic in its own
 * precision, so a test can hold a plan against the render frame for frame
 * without running Blender (tests/blend-render-test.ts runs it):
 *
 * - Picture: `seq::give_frame_index` (strip_time.cc) — the scene frame less
 *   the content's start, at least 0; through the retiming keys
 *   (`strip_retiming_evaluate`: the segment's first key plus a
 *   single-precision step, at most 1) times the content's length; clamped to
 *   the content — rounded (render.cc `round_fl_to_int`), plus `anim_startofs`.
 * - Sound: the source a sound strip plays at a scene time. Blender starts a
 *   strip's source at its handle's place in the content (`startofs` less its
 *   sound offset, BKE_sound_move_scene_sound) and plays it at the speed its
 *   keys give (`retiming_key_speed_get`: content frames over timeline frames,
 *   each end rounded), time-stretched from the content's start
 *   (audaspace's AnimateableTimeStretchPitchScaleReader).
 */
import type { BlendStripPlan, BlendTimelinePlan } from "../lib/blend/blendPlan";

const f32 = Math.fround;

/** `round_fl_to_int`: ⌊x + 0.5⌋ in single precision. */
function roundFl(x: number): number {
  return Math.floor(f32(f32(x) + 0.5));
}

/** The movie frame video strip `strip` shows at scene frame `frame`. */
export function blenderMovieFrame(strip: BlendStripPlan, frame: number): number {
  let index = Math.max(f32(frame - f32(strip.start)), 0);
  const keys = strip.keys;
  if (keys.length > 0) {
    // retiming_find_segment_start_key: the last key at or before the index, short of the last one.
    let k = 0;
    while (k + 2 < keys.length && keys[k + 1].frame <= index) k++;
    const a = keys[k];
    const b = keys[k + 1];
    // strip_retiming_segment_step_get: a float difference over a double length, returned as a float.
    const step = f32(f32(f32(b.factor) - f32(a.factor)) / (b.frame - a.frame));
    const factor = Math.min(1, f32(f32(a.factor) + f32(step * f32(index - a.frame))));
    index = f32(factor * strip.len);
  }
  index = Math.min(Math.max(index, 0), strip.len - 1);
  return roundFl(index) + strip.animStartofs;
}

/** The movie frame on screen at each of the plan's frames (the top video strip there; -1 where there is none). */
export function blenderPicture(plan: BlendTimelinePlan): number[] {
  const video = plan.strips.filter((s) => s.role !== "audio");
  const out: number[] = [];
  for (let frame = 1; frame <= plan.frames; frame++) {
    const strip = video.find((s) => s.left <= frame && frame < s.right);
    out.push(strip ? blenderMovieFrame(strip, frame) : -1);
  }
  return out;
}

/** The speed sound strip `strip` plays at: its keys' content frames over their timeline frames, each end rounded. */
export function blenderSoundSpeed(strip: BlendStripPlan): number {
  if (strip.keys.length === 0) return 1;
  const [a, b] = strip.keys;
  const content = roundFl(f32(f32(b.factor) * strip.len)) - roundFl(f32(f32(a.factor) * strip.len));
  // Time-stretched by 1/speed, in single precision, and that undone.
  return 1 / f32(1 / f32(content / (b.frame - a.frame)));
}

/** The source second sound strip `strip` plays at scene second `t` (scene frame F is at F / fps). */
export function blenderSourceSeconds(strip: BlendStripPlan, t: number, fps: number): number {
  return blenderSoundSpeed(strip) * (t - strip.start / fps - f32(strip.soundOffset));
}
