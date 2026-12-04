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
 *
 * One inside a pause or a copy goes with what it marks when an edit splits,
 * trims, re-speeds or moves that insertion ({@link carryMarkers}), and back
 * on the recording at its own time when the insertion goes: no marker ever
 * names an insertion the edit doesn't have.
 */
import { tidyChapters, type Chapter } from "./chapters";
import { cutText } from "./cutText";
import type { EditClock, TrackClock } from "./clocks";
import { goneCarry, type Carry } from "./insertionCarry";
import { isCopy, type PlacedInsertion } from "./insertions";
import type { Insertion, Marker } from "./types";

/** More markers than any edit has; caps what a saved project or bundle may carry. */
export const MAX_MARKERS = 2000;
/** Longest marker name kept. */
export const MAX_MARKER_NAME = 200;

const EPS = 1e-6;

/** A name cleaned to one line, within the limit. */
export function cleanMarkerName(name: string): string {
  return cutText(name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim(), MAX_MARKER_NAME).trim();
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

/** The order markers are kept in: by time, then by id. */
export function markerOrder(a: Marker, b: Marker): number {
  return a.at - b.at || a.id - b.id;
}

/**
 * The markers after an edit that changed insertions, `carry` saying where
 * the points inside them went: a marker inside one goes with its point, into
 * an insertion of `insertions` (the list after the edit), or back on the
 * recording at its own time when there's none. The same array when no marker
 * moves.
 */
export function carryMarkers(markers: Marker[], carry: Carry, insertions: readonly Insertion[]): Marker[] {
  let changed = false;
  const out = markers.map((m) => {
    if (m.insertion === undefined) return m;
    const to = carry(m.insertion, m.offset ?? 0);
    if (to === undefined) return m;
    const into = to && insertions.find((i) => i.id === to.id);
    if (!to || !into) {
      changed = true;
      return { id: m.id, name: m.name, at: m.at };
    }
    if (into.id === m.insertion && Math.abs(to.offset - (m.offset ?? 0)) < 1e-9) return m;
    changed = true;
    // Moved into another insertion, its own time (should that one go too) is where that one is.
    return { id: m.id, name: m.name, at: into.id === m.insertion ? m.at : into.at, insertion: into.id, offset: to.offset };
  });
  return changed ? out.sort(markerOrder) : markers;
}

/**
 * `markers` with each one inside a pause or copy that isn't among
 * `insertions` back on the recording, at its own time. The same array when
 * there's none.
 */
export function anchoredMarkers(markers: Marker[], insertions: readonly Insertion[]): Marker[] {
  return carryMarkers(markers, goneCarry(insertions), insertions);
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
