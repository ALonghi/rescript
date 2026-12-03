/**
 * The markers slice of the editor store: named points on the edit
 * (lib/markers.ts), which exports write as chapters. Adding, naming, moving
 * and deleting one are edits: undoable, saved, and a drag is one step.
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import { selectEditClock, selectPlacedInsertions, selectTrackClock } from "../editPlan";
import { normalizeInsertions } from "../insertions";
import { anchoredMarkers, cleanMarkerName, markerOrder, markerTrack, normalizeMarkers } from "../markers";
import type { Insertion, Marker } from "../types";
import { commitEdit, type EditLabel } from "./history";

/** Two markers closer than this (track seconds) are at the same place: adding there selects the one there. */
const SAME_PLACE_S = 0.05;

/** Where a marker is anchored (lib/types.ts `Marker`). */
export type MarkerAnchor = Pick<Marker, "at" | "insertion" | "offset">;

export interface MarkersSlice {
  markers: Marker[];
  nextMarkerId: number;
  /** The marker selected on the ruler, or null. */
  selectedMarkerId: number | null;
  /** The marker whose name is being typed on the ruler, or null. */
  editingMarkerId: number | null;
  /**
   * Add a marker at `anchor` (the playhead when absent) and select it; at a
   * marker already there, select that one instead. Returns its id.
   */
  addMarker: (anchor?: MarkerAnchor, name?: string) => number | null;
  renameMarker: (id: number, name: string) => void;
  /** Re-anchor a marker (a drag along the ruler: one undo step inside a gesture). */
  moveMarker: (id: number, anchor: MarkerAnchor) => void;
  removeMarker: (id: number) => void;
  /** Select a marker (null clears it); selecting one clears every other selection. */
  selectMarker: (id: number | null) => void;
  /** Start (or, with null, stop) naming a marker in place; it's selected. */
  editMarkerName: (id: number | null) => void;
}

/** The slice's state for a fresh project (spread by `loadVideo`, `setWords`, `reset`). */
export const MARKERS_INITIAL: Pick<MarkersSlice, "markers" | "nextMarkerId" | "selectedMarkerId" | "editingMarkerId"> = {
  markers: [],
  nextMarkerId: 1,
  selectedMarkerId: null,
  editingMarkerId: null,
};

/**
 * The slice's state for a project opened from the library (older saves have
 * none). One inside a pause or a copy the project no longer has is back on the
 * recording at its own time (saves from before edits did that left it there):
 * ids start again from the highest one left, so a new pause could otherwise
 * be given that one's id and take the marker in. The insertions are read as
 * the insertions slice reads them (`insertionsStateFromProject`).
 */
export function markersStateFromProject(record: {
  markers?: unknown;
  insertions?: unknown;
  duration?: number;
}): typeof MARKERS_INITIAL {
  const markers = anchoredMarkers(normalizeMarkers(record.markers), normalizeInsertions(record.insertions, record.duration));
  return { markers, nextMarkerId: markers.reduce((m, x) => Math.max(m, x.id), 0) + 1, selectedMarkerId: null, editingMarkerId: null };
}

/** `onChange` runs after every edit (the store passes its autosave scheduler). */
export function createMarkersSlice(onChange: () => void): StateCreator<EditorState, [], [], MarkersSlice> {
  return (set, get) => {
    // A drag back to where it started is dropped as a no-op by the history,
    // which gives it back the array it started from.
    const commit = (markers: Marker[], label: EditLabel, extra: Partial<EditorState> = {}) => {
      set(commitEdit(get(), { markers, ...extra }, label));
      onChange();
    };
    const sorted = (list: Marker[]) => [...list].sort(markerOrder);
    return {
      ...MARKERS_INITIAL,
      addMarker: (anchor, name = "") => {
        const s = get();
        const where: MarkerAnchor =
          anchor ??
          (s.insertPlayhead
            ? {
                at: selectPlacedInsertions(s).find((p) => p.id === s.insertPlayhead!.id)?.point ?? s.currentTime,
                insertion: s.insertPlayhead.id,
                offset: s.insertPlayhead.offset,
              }
            : { at: s.currentTime });
        if (!Number.isFinite(where.at) || where.at < 0) return null;
        const placed = selectPlacedInsertions(s);
        const clock = selectTrackClock(s);
        const edit = selectEditClock(s);
        const probe: Marker = { id: 0, name: "", ...where };
        const u = markerTrack(probe, placed, clock, edit);
        const there = s.markers.find((m) => Math.abs(markerTrack(m, placed, clock, edit) - u) < SAME_PLACE_S);
        if (there) {
          get().selectMarker(there.id);
          return there.id;
        }
        const id = s.nextMarkerId;
        const marker: Marker = { id, name: cleanMarkerName(name), ...cleanAnchor(where, s.insertions) };
        commit(sorted([...s.markers, marker]), "history.addMarker", { nextMarkerId: id + 1 });
        get().selectMarker(id);
        return id;
      },
      renameMarker: (id, name) => {
        const s = get();
        const clean = cleanMarkerName(name);
        const target = s.markers.find((m) => m.id === id);
        if (!target || target.name === clean) return;
        commit(s.markers.map((m) => (m.id === id ? { ...m, name: clean } : m)), "history.renameMarker");
      },
      moveMarker: (id, anchor) => {
        const s = get();
        const target = s.markers.find((m) => m.id === id);
        if (!target || !Number.isFinite(anchor.at) || anchor.at < 0) return;
        const next = { id, name: target.name, ...cleanAnchor(anchor, s.insertions) };
        if (next.at === target.at && next.insertion === target.insertion && next.offset === target.offset) return;
        commit(sorted(s.markers.map((m) => (m.id === id ? next : m))), "history.moveMarker");
      },
      removeMarker: (id) => {
        const s = get();
        if (!s.markers.some((m) => m.id === id)) return;
        commit(
          s.markers.filter((m) => m.id !== id),
          "history.deleteMarker",
          {
            ...(s.selectedMarkerId === id ? { selectedMarkerId: null } : {}),
            ...(s.editingMarkerId === id ? { editingMarkerId: null } : {}),
          }
        );
      },
      selectMarker: (id) =>
        set(
          id === null
            ? { selectedMarkerId: null, editingMarkerId: null }
            : {
                selectedMarkerId: id,
                ...(get().editingMarkerId !== id ? { editingMarkerId: null } : {}),
                selectedClipIndex: null,
                selectedCutIndex: null,
                selectedInsertionId: null,
                selectedWordIds: [],
                timeRange: null,
              }
        ),
      editMarkerName: (id) => {
        if (id === null) {
          set({ editingMarkerId: null });
          return;
        }
        if (!get().markers.some((m) => m.id === id)) return;
        get().selectMarker(id);
        set({ editingMarkerId: id });
      },
    };
  };
}

/**
 * Only the fields an anchor has (an insertion anchor carries its offset). One
 * inside an insertion the edit doesn't have is at its time on the recording.
 */
function cleanAnchor(a: MarkerAnchor, insertions: readonly Insertion[]): MarkerAnchor {
  const inside = a.insertion !== undefined && insertions.some((i) => i.id === a.insertion);
  return inside ? { at: a.at, insertion: a.insertion, offset: Math.max(0, a.offset ?? 0) } : { at: a.at };
}
