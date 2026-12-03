/**
 * Markers: named points on the edit, which exports write as chapters
 * (lib/chapters.ts). A marker is anchored to what it marks, so it follows
 * the edit: a time of the recording (it moves with cuts, pauses and speed
 * like the words around it), or a point inside a pause or a copy.
 *
 * Where a recording-anchored marker shows, when that time plays in more than
 * one place or not in its own: its own place while that's kept (a duplicate
 * elsewhere doesn't take it); else the first copy that plays it (a moved
 * section takes its markers along); else the junction its cut leaves.
 */
import { tidyChapters, type Chapter } from "./chapters";
import type { EditClock, TrackClock } from "./clocks";
import { isCopy, type PlacedInsertion } from "./insertions";
import type { Marker } from "./types";

/** More markers than any edit has; caps what a saved project or bundle may carry. */
export const MAX_MARKERS = 2000;
/** Longest marker name kept. */
export const MAX_MARKER_NAME = 200;

const EPS = 1e-6;

/** A name cleaned to one line, within the limit. */
export function cleanMarkerName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_MARKER_NAME);
}

/** Saved markers read leniently: malformed ones dropped, names cleaned, in time order. */
export function normalizeMarkers(raw: unknown): Marker[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: Marker[] = [];
  for (const item of raw.slice(0, MAX_MARKERS)) {
    if (!item || typeof item !== "object") continue;
    const { id, at, name, insertion, offset } = item as Record<string, unknown>;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0) continue;
    seen.add(id);
    const inside =
      typeof insertion === "number" && Number.isSafeInteger(insertion) && insertion > 0 &&
      typeof offset === "number" && Number.isFinite(offset) && offset >= 0;
    out.push({
      id,
      at,
      name: typeof name === "string" ? cleanMarkerName(name) : "",
      ...(inside ? { insertion: insertion as number, offset: offset as number } : {}),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Whether two marker lists say the same thing. */
export function sameMarkers(a: readonly Marker[], b: readonly Marker[]): boolean {
  return (
    a.length === b.length &&
    a.every((m, i) => {
      const n = b[i];
      return m.id === n.id && m.at === n.at && m.name === n.name && m.insertion === n.insertion && m.offset === n.offset;
    })
  );
}

/** Where a marker plays: in an insertion (and how far in), or on the recording's track. */
export type MarkerPlace = { kind: "insert"; insertion: PlacedInsertion; offset: number } | { kind: "base"; t: number };

/**
 * Where `m` plays, given the insertions as placed and whether a time is cut
 * (see the module comment for the rules).
 */
export function markerPlace(m: Marker, placed: readonly PlacedInsertion[], inCut: (t: number) => boolean): MarkerPlace {
  if (m.insertion !== undefined) {
    const own = placed.find((p) => p.id === m.insertion);
    if (own) return { kind: "insert", insertion: own, offset: Math.min(Math.max(0, m.offset ?? 0), own.duration) };
  }
  if (!inCut(m.at)) return { kind: "base", t: m.at };
  for (const p of placed) {
    if (!isCopy(p) || m.at < p.fill.start - EPS || m.at >= p.fill.end - EPS) continue;
    return { kind: "insert", insertion: p, offset: (m.at - p.fill.start) / p.fill.rate };
  }
  return { kind: "base", t: m.at };
}

/** Track seconds of a marker. */
export function markerTrack(m: Marker, placed: readonly PlacedInsertion[], clock: TrackClock, edit: EditClock): number {
  const place = markerPlace(m, placed, edit.inCut);
  if (place.kind === "base") return clock.toTrack(place.t, "after");
  const span = clock.span(place.insertion.id);
  return span ? span.start + place.offset : clock.toTrack(m.at, "after");
}

/** Edited seconds of a marker: where its chapter starts. */
export function markerEdited(m: Marker, placed: readonly PlacedInsertion[], edit: EditClock): number {
  const place = markerPlace(m, placed, edit.inCut);
  if (place.kind === "base") return edit.toEdited(place.t, "after");
  return edit.atInsertion(place.insertion.id, place.offset) ?? edit.toEdited(m.at, "after");
}

/** The anchor for a marker put at track second `u`: in the insertion there, or on the recording. */
export function markerAnchorAt(clock: TrackClock, u: number): Pick<Marker, "at" | "insertion" | "offset"> {
  const at = clock.fromTrack(u);
  if (at.span) return { at: at.span.insertion.point, insertion: at.span.insertion.id, offset: at.offset };
  return { at: at.t };
}

/**
 * The markers as the exports' chapters: each where it plays on the edited
 * timeline, in order, one per start, inside the edit; `untitled(n)` names a
 * marker that has no name ("Chapter 2").
 */
export function markerChapters(
  markers: readonly Marker[],
  placed: readonly PlacedInsertion[],
  edit: EditClock,
  editedDuration: number,
  untitled: (n: number) => string
): Chapter[] {
  return tidyChapters(
    markers.map((m) => ({ start: markerEdited(m, placed, edit), title: m.name })),
    editedDuration,
    untitled
  );
}
