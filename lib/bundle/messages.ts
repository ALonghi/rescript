/**
 * Wording for the project bundle dialog, kept free of React so it can be
 * tested on its own: which message explains an error, which label names a
 * step, and how loudly a failure is logged.
 */

import type { Translate } from "../i18n";
import type { BundlePhase } from "../projectBundle";
import { isBundleError } from "./errors";

/** What went wrong, for people: `bundle.error.<code>`, or a generic line. */
export function bundleErrorMessage(err: unknown, t: Translate): string {
  return isBundleError(err) ? t(`bundle.error.${err.code}`) : t("bundle.error.failed");
}

/**
 * Log a failed export / import: a warning for the conditions the dialog
 * explains (not a bundle, disk full, …), an error for anything unexpected.
 */
export function logBundleError(what: string, err: unknown): void {
  if (isBundleError(err) && err.code !== "failed") console.warn(what, err);
  else console.error(what, err);
}

/**
 * The current step of an export or import, as a short label. Where exporting
 * asks where to save (desktop, Chromium), its "preparing" step is that dialog.
 */
export function bundlePhaseLabel(
  phase: BundlePhase,
  t: Translate,
  { saveDialog = false }: { saveDialog?: boolean } = {}
): string {
  switch (phase) {
    case "preparing":
      return t(saveDialog ? "bundle.phaseChoosing" : "bundle.phasePreparing");
    case "writing":
      return t("bundle.phaseWriting");
    case "finishing":
      return t("bundle.phaseFinishing");
    case "reading":
      return t("bundle.phaseReading");
    case "verifying":
      return t("bundle.phaseVerifying");
    case "saving":
      return t("bundle.phaseSaving");
  }
}
