/**
 * Reading ffmpeg's progress, for both media engines: the native binary's
 * `-progress pipe:1` stream (electron/ffmpegRunner.ts) and ffmpeg.wasm's
 * progress events (lib/ffmpeg.ts), as seconds of output and a 0–1 ratio.
 *
 * Dependency-free (compiled into the Electron main process).
 */

/**
 * Incremental parser for `-progress pipe:1` output: `key=value` lines, one
 * block per update, each closed by `progress=continue` (or `progress=end` once
 * the encode is done). Calls `onTime` with the output timestamp in seconds.
 *
 * `out_time_us` reads `N/A` before the first frame and can be negative while
 * the muxer settles its start time; both are ignored rather than reported as 0
 * (see {@link progressSeconds}).
 */
export function createProgressParser(
  onTime: (seconds: number) => void,
  onEnd?: () => void
): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (key === "out_time_us" || key === "out_time_ms") {
        // Despite the name, out_time_ms is also microseconds (an old ffmpeg
        // bug kept for compatibility); prefer _us but accept either.
        const seconds = progressSeconds(Number(value));
        if (seconds !== null) onTime(seconds);
      } else if (key === "progress" && value === "end") {
        onEnd?.();
      }
    }
  };
}

/**
 * An ffmpeg progress timestamp (microseconds) in seconds, or null when it
 * isn't one: `N/A` (NaN), negative while the muxer settles, or ffmpeg's "no
 * timestamp yet" (INT64_MAX, 9.2e18), which ffmpeg.wasm reports on the first
 * progress event of a run and which would otherwise read as finished. No real
 * output runs past Number.MAX_SAFE_INTEGER microseconds (285 years).
 */
export function progressSeconds(us: number): number | null {
  return Number.isFinite(us) && us >= 0 && us <= Number.MAX_SAFE_INTEGER ? us / 1e6 : null;
}

/** Progress ratio for an output timestamp, clamped to [0, 1]. */
export function progressRatio(seconds: number, editedDuration: number): number {
  return Math.max(0, Math.min(1, seconds / Math.max(0.001, editedDuration)));
}
