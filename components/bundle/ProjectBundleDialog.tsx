"use client";

import { useEffect, useRef, useState } from "react";
import { useBundleRequests, type BundleRequest } from "@/lib/bundleRequests";
import { useEditorStore } from "@/lib/store";
import ProjectBundleExport from "./ProjectBundleExport";
import ProjectBundleImport from "./ProjectBundleImport";

/**
 * Exporting a project as a portable .rescript bundle, and importing one as a
 * new project.
 *
 * Mounted once for the whole app — the projects home and the editor alike — it
 * answers the requests the rest of the UI raises (lib/bundleRequests.ts: the project
 * library and switcher, a bundle dropped on the upload screen, the desktop File
 * menu) and clears them. A request replaces whatever the dialog shows, except
 * while an export or import is running: then it's dropped (the dialog is modal,
 * so only the desktop menu can raise one at that point).
 */
export default function ProjectBundleDialog() {
  const [session, setSession] = useState<BundleRequest | null>(null);
  /** An export or import is running; see above. */
  const running = useRef(false);

  useEffect(() => {
    const take = (request: BundleRequest | null) => {
      if (!request) return;
      useBundleRequests.getState().clear();
      if (running.current) return;
      // "The open project", with none open: nothing to export.
      const noProject = !useEditorStore.getState().videoFile;
      if (request.kind === "export" && request.projectId === null && noProject) return;
      setSession(request);
    };
    // One raised before this mounted (or across a hot reload).
    queueMicrotask(() => take(useBundleRequests.getState().request));
    return useBundleRequests.subscribe((state, prev) => {
      if (state.request !== prev.request) take(state.request);
    });
  }, []);

  if (!session) return null;

  const onBusyChange = (busy: boolean) => {
    running.current = busy;
  };
  const onClose = () => {
    running.current = false;
    setSession(null);
  };

  return session.kind === "export" ? (
    <ProjectBundleExport
      key={session.seq}
      projectId={session.projectId}
      onBusyChange={onBusyChange}
      onClose={onClose}
    />
  ) : (
    <ProjectBundleImport
      key={session.seq}
      file={session.file}
      onBusyChange={onBusyChange}
      onClose={onClose}
    />
  );
}
