"use client";

import { useCallback, useState } from "react";
import { isTelemetryEnabled, setTelemetryEnabled } from "@/lib/telemetry";

/**
 * Crash-report preference (default on, opt-out; see lib/telemetry.ts). Safe to
 * read in the initializer because the whole editor tree is client-only
 * (`ssr: false`).
 */
export function useTelemetryPref() {
  const [enabled, setEnabledState] = useState(() => isTelemetryEnabled());

  const setEnabled = useCallback((next: boolean) => {
    setTelemetryEnabled(next);
    setEnabledState(next);
  }, []);

  return { enabled, setEnabled };
}
