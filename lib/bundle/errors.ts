/**
 * Why a bundle couldn't be exported or imported. The UI maps each code to a
 * message (`bundle.error.<code>` in lib/i18n/messages); `message` is English
 * detail for the console only.
 */
export type BundleErrorCode =
  /** Not a .rescript bundle: not a ZIP, no manifest.json, or a foreign manifest. */
  | "not-a-bundle"
  /** Damaged: truncated, inconsistent ZIP structure, or a failed checksum. */
  | "corrupt"
  /** A ZIP feature Rescript doesn't write (compression, encryption, spanning) — e.g. re-zipped by another tool. */
  | "unsupported-zip"
  /** manifest.json breaks the schema (bad types, out-of-range values, …). */
  | "invalid-manifest"
  /** Written by a newer Rescript with a schema this build can't read. `detail.version` says which. */
  | "newer-version"
  /** An older schema no migration exists for. */
  | "unsupported-version"
  /** Past a size limit (manifest, entry count, …). */
  | "too-large"
  /** The manifest says the media is included but the entry is missing or the wrong size. */
  | "media-missing"
  /** A project-only bundle was imported without a media file to relink. */
  | "media-required"
  /** The relinked file isn't a video or audio file the editor can open. */
  | "media-unsupported"
  /** The project to export no longer exists. */
  | "project-missing"
  /** This device's browser storage is full; the import couldn't be saved. */
  | "storage-full"
  /** The disk is full (desktop export). */
  | "no-space"
  /** The user cancelled (save dialog dismissed, or the operation aborted). */
  | "cancelled"
  /** Anything else (I/O error, …). */
  | "failed";

export class BundleError extends Error {
  constructor(
    readonly code: BundleErrorCode,
    message: string,
    readonly detail: { version?: number } = {}
  ) {
    super(message);
    this.name = "BundleError";
  }
}

export function isBundleError(err: unknown): err is BundleError {
  return err instanceof BundleError;
}
