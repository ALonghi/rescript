"use client";

/**
 * The "Help improve the app" preference (Settings → Privacy). It only gates
 * crash reporting to Sentry: lib/sentry.ts in the renderer, electron/sentry.ts
 * in the desktop main process. The app sends no usage statistics or analytics.
 *
 * Opt-out, so an unset value means enabled.
 */

const ENABLED_KEY = "rescript.telemetry";
/** Left behind by the usage telemetry this app used to send. */
const LEGACY_INSTALL_ID_KEY = "rescript.installId";

/** localStorage throws in private-mode Safari and when storage is full. */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Preference just won't persist; not worth surfacing.
  }
}

export function isTelemetryEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return read(ENABLED_KEY) !== "off";
}

/**
 * The Electron main process can't read localStorage, so it keeps its own mirror
 * of this preference on disk to gate crash reporting at startup. Push every
 * change (and the current value at boot) across the bridge.
 */
function mirrorToDesktop(enabled: boolean) {
  try {
    window.rescriptDesktop?.setTelemetryEnabled(enabled);
  } catch {
    // Older shell without the bridge method; the web build has no bridge at all.
  }
}

export function setTelemetryEnabled(enabled: boolean) {
  write(ENABLED_KEY, enabled ? "on" : "off");
  mirrorToDesktop(enabled);
}

/**
 * Run once per launch: re-asserts the preference so a desktop shell whose
 * on-disk mirror is stale (or was never written) converges on the renderer's
 * value, and drops the old usage-telemetry install id.
 */
export function syncTelemetryPref() {
  mirrorToDesktop(isTelemetryEnabled());
  try {
    localStorage.removeItem(LEGACY_INSTALL_ID_KEY);
  } catch {
    // Storage unavailable; nothing to clean up.
  }
}
