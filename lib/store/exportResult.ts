import { cancelNativeJobs, discardNativeExport, releaseNativeMedia } from "../nativeMedia";

/**
 * A finished media export. The web build holds it as a Blob URL; the desktop
 * app's native engine leaves it as a file in the main process's temp dir until
 * the user saves it (`savedName` once they have).
 */
export type ExportResult =
  | { kind: "blob"; url: string }
  | { kind: "file"; outputId: string; size: number; savedName?: string };

/** Whether two results refer to the same underlying URL / rendered file. */
export function sameExportResource(a: ExportResult, b: ExportResult): boolean {
  if (a.kind === "blob") return b.kind === "blob" && a.url === b.url;
  return b.kind === "file" && a.outputId === b.outputId;
}

/** Free whatever an export result holds onto. */
export function disposeExportResult(result: ExportResult | null): void {
  if (!result) return;
  if (result.kind === "blob") URL.revokeObjectURL(result.url);
  else discardNativeExport(result.outputId);
}

/**
 * Leaving a file behind: stop its native jobs, drop its render and hand back
 * its registration (deleting the staged copy, if one was made).
 */
export function releaseMediaResources(file: File | null, result: ExportResult | null): void {
  cancelNativeJobs();
  disposeExportResult(result);
  releaseNativeMedia(file);
}
