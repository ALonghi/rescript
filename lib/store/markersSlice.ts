/**
 * The markers slice of the editor store: named points on the edit
 * (lib/markers.ts), which exports write as chapters. Adding, naming, moving
 * and deleting one are edits: undoable, saved, and a drag is one step.
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import { selectEditClock, selectPlacedInsertions, selectTrackClock } from "../editPlan";
import { cleanMarkerName, markerTrack, normalizeMarkers, sameMarkers } from "../markers";
import type { Marker } from "../types";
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

/** The slice's state for a project opened from the library (older saves have none). */
export function markersStateFromProject(record: { markers?: unknown }): typeof MARKERS_INITIAL {
  const markers = normalizeMarkers(record.markers);
  return { markers, nextMarkerId: markers.reduce((m, x) => Math.max(m, x.id), 0) + 1, selectedMarkerId: null, editingMarkerId: null };
}

/** `onChange` runs after every edit (the store passes its autosave scheduler). */
export function createMarkersSlice(onChange: () => void): StateCreator<EditorState, [], [], MarkersSlice> {
  return (set, get) => {
    const commit = (markers: Marker[], label: EditLabel, extra: Partial<EditorState> = {}) => {
      const s = get();
      // A drag back to where it started ends on the array it started from: no undo step.
      const start = s.gestureActive ? s.past[s.past.length - 1]?.markers : undefined;
      const next = start && sameMarkers(start, markers) ? start : markers;
      set(commitEdit(s, { markers: next, ...extra }, label));
      onChange();
    };
    const sorted = (list: Marker[]) => [...list].sort((a, b) => a.at - b.at || a.id - b.id);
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
        const marker: Marker = { id, name: cleanMarkerName(name), ...cleanAnchor(where) };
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
        const next = { id, name: target.name, ...cleanAnchor(anchor) };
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

/** Only the fields an anchor has (an insertion anchor carries its offset). */
function cleanAnchor(a: MarkerAnchor): MarkerAnchor {
  return a.insertion !== undefined ? { at: a.at, insertion: a.insertion, offset: Math.max(0, a.offset ?? 0) } : { at: a.at };
}
