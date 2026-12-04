/**
 * What an AAF composition of the edit plays, track by track, in frames of
 * its edit rate: the render's frame grid (lib/frameGrid.ts) as AAF
 * components, which lib/aaf/patchAaf.ts writes.
 *
 * - Picture: each range a clip where the render plays it, from the source
 *   frame the render starts it on. At another speed, Media Composer's Motion
 *   Control effect over the source frames the render shows (AAF Edit
 *   Protocol 12.3, Video Speed Control): its SpeedRatio its length over its
 *   input's, as the Edit Protocol has it, and Avid's speed and offset maps,
 *   which Avid and OpenTimelineIO take the exact speed from — the offset map
 *   a line from the render's position on its first frame. A pause is Filler
 *   as long as the render holds its frame, and so is a range's run past the
 *   media's end.
 * - Sound: AAF has no speed for sound — the Edit Protocol's speed effect is
 *   for picture alone (12.3) — so each clip plays its own audio at 1× from
 *   where its picture starts: a slowed clip's, then Filler for the rest of
 *   its place; a sped-up clip's first part, as much as its place holds.
 *   Never audio the edit cut.
 * - Markers: each on the frame its time rounds to, as every timeline format
 *   puts them, never past the composition's last.
 */
import type { FrameRate, HeldRange } from "../exportArgs";
import { floorDiv, frameGrid, sourceFrameAt, type GridSegment } from "../frameGrid";
import type { NleMarker } from "../interchange/nleExtras";
import { aafRational, type Rational } from "./aafProperties";

/** A clip on the picture: its source at 1×, its source at its speed (Motion Control), or Filler. */
export type AafPictureItem =
  | { kind: "clip"; start: number; length: number }
  | {
      kind: "speed";
      /** Frames on the timeline. */
      length: number;
      /** Its input: the first source frame it shows, and the frames from there to its last. */
      start: number;
      sourceLength: number;
      /** SpeedRatio: its length over its input's. */
      ratio: Rational;
      /** Source frames a frame (the speed map's). */
      speed: Rational;
      /** The offset map: source frames past `start` at its first frame, and at its end. */
      from: Rational;
      to: Rational;
    }
  | { kind: "filler"; length: number };

export type AafSoundItem = { kind: "clip"; start: number; length: number } | { kind: "filler"; length: number };

export interface AafMarker {
  /** Frame on the composition. */
  position: number;
  name: string;
}

export interface AafPlan {
  picture: AafPictureItem[];
  sound: AafSoundItem[];
  markers: AafMarker[];
  /** Frames each track plays: the render's. */
  frames: number;
}

/** Appends to `items`, a Filler joining one before it. */
function pushItem<T extends { kind: string; length: number }>(items: T[], item: T) {
  if (item.length <= 0) return;
  const last = items[items.length - 1];
  if (item.kind === "filler" && last?.kind === "filler") last.length += item.length;
  else items.push(item);
}

/** Segment `s`'s own frames on the picture: as many as the media shows, then Filler. */
function picture(s: GridSegment, media: number, first: number, shown: number): AafPictureItem[] {
  const { p, q } = s.speed;
  if (shown <= 0) return [{ kind: "filler", length: s.frames }];
  const rest: AafPictureItem = { kind: "filler", length: s.frames - shown };
  if (p === q) return [{ kind: "clip", start: first, length: shown }, rest];
  // The render shows ⌊(2·phase + 1 + 2jp) / 2q⌋ at frame j (lib/frameGrid.ts): from `first`, offset (2·phase + 1 − 2q·first) / 2q.
  const last = Math.min(media - 1, floorDiv(2 * s.phase + 1 + 2 * (shown - 1) * p, 2 * q));
  const offset = 2 * s.phase + 1 - 2 * q * first;
  const sourceLength = last - first + 1;
  return [
    {
      kind: "speed",
      length: shown,
      start: first,
      sourceLength,
      ratio: aafRational(shown, sourceLength),
      speed: aafRational(p, q),
      from: aafRational(offset, 2 * q),
      to: aafRational(offset + 2 * shown * p, 2 * q),
    },
    rest,
  ];
}

/**
 * The AAF composition of `ranges` (in play order, at their speed, with their
 * pauses: lib/sequence.ts `exportRanges`) at `rate`, for media
 * `mediaSeconds` long, with `markers` (edited seconds).
 */
export function aafPlan(ranges: readonly HeldRange[], rate: FrameRate, mediaSeconds: number, markers: readonly NleMarker[] = []): AafPlan {
  const grid = frameGrid(ranges, rate, mediaSeconds);
  const media = grid.mediaFrames;
  const plan: AafPlan = { picture: [], sound: [], markers: [], frames: grid.frames };
  for (const s of grid.segments) {
    pushItem(plan.picture, { kind: "filler", length: s.lead });
    pushItem(plan.sound, { kind: "filler", length: s.lead });
    if (s.frames > 0) {
      const { p, q } = s.speed;
      const first = sourceFrameAt(grid, s, 0);
      // Its frames showing a frame of the media (⌊(2·phase + 1 + 2jp) / 2q⌋ < media); the rest are past its end.
      const shown = Math.max(0, Math.min(s.frames, -floorDiv(-(2 * q * media - 2 * s.phase - 1), 2 * p)));
      for (const item of picture(s, media, first, shown)) pushItem(plan.picture, item);
      // Its own audio at 1×: the source frames its picture spans (at 1×, those it shows), as many as its place holds.
      const span = p === q ? shown : shown > 0 ? Math.min(media - 1, floorDiv(2 * s.phase + 1 + 2 * (shown - 1) * p, 2 * q)) - first + 1 : 0;
      const heard = Math.min(s.frames, span);
      pushItem(plan.sound, { kind: "clip", start: first, length: heard });
      pushItem(plan.sound, { kind: "filler", length: s.frames - heard });
    }
    pushItem(plan.picture, { kind: "filler", length: s.hold });
    pushItem(plan.sound, { kind: "filler", length: s.hold });
  }
  const last = Math.max(0, grid.frames - 1);
  plan.markers = markers.map((m) => ({ position: Math.min(last, Math.max(0, Math.round((m.start * rate.num) / rate.den))), name: m.name }));
  return plan;
}
