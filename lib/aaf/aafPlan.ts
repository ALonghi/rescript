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
 *   picture's end (lib/pictureEnd.ts), which can come before the sound's.
 * - Sound: AAF has no speed for sound — the Edit Protocol's speed effect is
 *   for picture alone (12.3) — so each clip plays its own audio at 1× from
 *   where its picture starts: a slowed clip's, then Filler for the rest of
 *   its place; a sped-up clip's first part, as much as its place holds.
 *   Never audio the edit cut, nor past the media's duration; where the
 *   picture has ended, the sound still plays. Sound alone (an audio project)
 *   is on the grid of its own frames, every one of them (lib/frameGrid.ts
 *   `sourceLength`): counted as a picture's, a last range running to its end
 *   started a frame early, and its sound with it.
 * - Markers: each on the frame its time rounds to, as every timeline format
 *   puts them, never past the composition's last.
 */
import type { FrameRate, HeldRange } from "../exportArgs";
import { floorDiv, frameGrid, mediaFrames, sourceFrameAt, type GridSegment } from "../frameGrid";
import type { NleMarker } from "../interchange/nleExtras";
import type { MediaExtent } from "../pictureEnd";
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

/** Segment `s`'s own frames on the picture: as many as the picture (`pictureLength` frames) shows, then Filler. */
function picture(s: GridSegment, pictureLength: number, first: number, shown: number): AafPictureItem[] {
  const { p, q } = s.speed;
  if (shown <= 0) return [{ kind: "filler", length: s.frames }];
  const rest: AafPictureItem = { kind: "filler", length: s.frames - shown };
  if (p === q) return [{ kind: "clip", start: first, length: shown }, rest];
  // The render shows ⌊(2·phase + 1 + 2jp) / 2q⌋ at frame j (lib/frameGrid.ts): from `first`, offset (2·phase + 1 − 2q·first) / 2q.
  const last = Math.min(pictureLength - 1, floorDiv(2 * s.phase + 1 + 2 * (shown - 1) * p, 2 * q));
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
 * pauses: lib/sequence.ts `exportRanges`) at `rate`, from `media` — its
 * picture's frames on the picture, its duration's on the sound; sound alone
 * on its own frames (`withVideo: false`) — with `markers` (edited seconds).
 */
export function aafPlan(ranges: readonly HeldRange[], rate: FrameRate, media: MediaExtent, markers: readonly NleMarker[] = []): AafPlan {
  const grid = frameGrid(ranges, rate, media);
  // Frames of picture and of sound the source has.
  const pictureLength = grid.pictureFrames;
  const soundLength = mediaFrames(media.duration, rate);
  const plan: AafPlan = { picture: [], sound: [], markers: [], frames: grid.frames };
  for (const s of grid.segments) {
    pushItem(plan.picture, { kind: "filler", length: s.lead });
    pushItem(plan.sound, { kind: "filler", length: s.lead });
    if (s.frames > 0) {
      const { p, q } = s.speed;
      // The render's source at its frame j is ⌊(2·phase + 1 + 2jp) / 2q⌋: the frames of it before source frame `end`.
      const before = (end: number) => Math.max(0, Math.min(s.frames, -floorDiv(-(2 * q * end - 2 * s.phase - 1), 2 * p)));
      const at = (j: number) => floorDiv(2 * s.phase + 1 + 2 * j * p, 2 * q);
      const first = sourceFrameAt(grid, s, 0);
      // Its frames showing a frame of the picture; the rest are past its end.
      const shown = before(pictureLength);
      for (const item of picture(s, pictureLength, first, shown)) pushItem(plan.picture, item);
      // Its own audio at 1×, from its first frame's source (the picture's, where there's a picture): the
      // source frames its frames span (at 1×, one each), as many as its place holds and the sound has.
      const start = Math.min(soundLength - 1, at(0));
      const audible = before(soundLength);
      const span = audible === 0 ? 0 : p === q ? audible : Math.min(soundLength - 1, at(audible - 1)) - start + 1;
      const heard = Math.min(s.frames, span);
      pushItem(plan.sound, { kind: "clip", start, length: heard });
      pushItem(plan.sound, { kind: "filler", length: s.frames - heard });
    }
    pushItem(plan.picture, { kind: "filler", length: s.hold });
    pushItem(plan.sound, { kind: "filler", length: s.hold });
  }
  const last = Math.max(0, grid.frames - 1);
  plan.markers = markers.map((m) => ({ position: Math.min(last, Math.max(0, Math.round((m.start * rate.num) / rate.den))), name: m.name }));
  return plan;
}
