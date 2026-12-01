"use client";

import { create } from "zustand";

/**
 * A request for the project bundle UI (components/ProjectBundleDialog.tsx),
 * raised by something that isn't that UI — the project library and switcher,
 * a bundle dropped on the upload screen, the desktop File menu — for the
 * dialog to pick up and clear. `seq` makes a repeat of the same request
 * distinct.
 *
 * Kept apart from the editor store: it's a hand-off between components, not
 * editor state, and nothing about it is saved or undone.
 */
export type BundleRequest =
  /** Export a project as a .rescript bundle: a saved one, or (null) the one open in the editor. */
  | { kind: "export"; projectId: string | null; seq: number }
  /** Import this .rescript file as a new project. */
  | { kind: "import"; file: File; seq: number };

interface BundleRequestState {
  /** The pending request, until the dialog takes it. */
  request: BundleRequest | null;
  /** Ask the bundle UI to export a project (null = the open one). */
  requestExport: (projectId: string | null) => void;
  /** Ask the bundle UI to import a .rescript file. */
  requestImport: (file: File) => void;
  /** The bundle UI took the request. */
  clear: () => void;
}

let seq = 0;

export const useBundleRequests = create<BundleRequestState>()((set) => ({
  request: null,
  requestExport: (projectId) => set({ request: { kind: "export", projectId, seq: ++seq } }),
  requestImport: (file) => set({ request: { kind: "import", file, seq: ++seq } }),
  clear: () => set({ request: null }),
}));
