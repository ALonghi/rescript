/**
 * Reading ffmpeg's progress, for both media engines: the native binary's
 * `-progress pipe:1` stream (electron/ffmpegRunner.ts) and ffmpeg.wasm's
 * stats lines and progress events (lib/ffmpeg.ts), as reports of frames and
 * seconds written, and the 0–1 ratio a progress bar shows.
 *
 * Dependency-free (compiled into the Electron main process).
 */

/** One progress update: how much of its output a render has written. */
export interface ProgressReport {
  /**
   * Frames of the main output's video written so far (`frame=`: ffmpeg
   * counts its first video stream's); null without video, as in an audio
   * export.
   */
  frame: number | null;
  /**
   * The output time in seconds: on ffmpeg 5.1 and 6.x the furthest any
   * output stream has got, on 7.0 the least far. Null where ffmpeg has none
   * yet (see {@link progressSeconds}).
   */
  seconds: number | null;
}

/**
 * Incremental parser for `-progress pipe:1` output: `key=value` lines, one
 * block per update, each closed by `progress=continue` (or `progress=end` once
 * the encode is done). Calls `onReport` once per block.
 *
 * `out_time_us` reads `N/A` before the first frame and can be negative while
 * the muxer settles its start time; both report no seconds rather than 0
 * (see {@link progressSeconds}).
 */
export function createProgressParser(
  onReport: (report: ProgressReport) => void,
  onEnd?: () => void
): (chunk: string) => void {
  let pending = "";
  let report: ProgressReport = { frame: null, seconds: null };
  return (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (key === "frame") {
        report.frame = frameCount(value);
      } else if (key === "out_time_us" || key === "out_time_ms") {
        // Despite the name, out_time_ms is also microseconds (an old ffmpeg
        // bug kept for compatibility); prefer _us but accept either.
        report.seconds = progressSeconds(Number(value));
      } else if (key === "progress") {
        onReport(report);
        report = { frame: null, seconds: null };
        if (value === "end") onEnd?.();
      }
    }
  };
}

/** A `frame=` count, or null for anything that isn't one. */
function frameCount(value: string): number | null {
  return /^\d+$/.test(value) ? Number(value) : null;
}

/** `time=` in a stats line: hours, minutes and seconds, never negative (ffmpeg prints a minus sign then). */
const STATS_TIME = /\btime=(\d+):(\d\d):(\d\d\.?\d*)/;

/**
 * The report in one of ffmpeg's stats lines, as ffmpeg.wasm logs them
 * (`frame=  441 fps= 79 q=20.0 size=  1536kB time=00:00:30.00 bitrate=…`;
 * an audio export's start at `size=`, the last one's at `Lsize=`), or null
 * for any other line. Its `time=` is the same furthest-stream time as the
 * core's progress events.
 */
export function statsReport(line: string): ProgressReport | null {
  const frame = /^\s*frame=\s*(\d+)\s/.exec(line);
  if (!frame && !/^\s*L?size=/.test(line)) return null;
  const t = STATS_TIME.exec(line);
  return {
    frame: frame ? Number(frame[1]) : null,
    seconds: t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : null,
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

/**
 * How far a render is, 0–1, or null when `report` doesn't say. A video
 * export (`frames`: its frame grid's, the plan's) counts the frames its
 * output has written: its output time can't be trusted, as ffmpeg 5.1 and
 * 6.x report the furthest of every output stream, and the silence pacing its
 * frames (lib/videoGraph.ts, sent to a null output) runs a whole range ahead
 * of them — a one-range export read 100% at its first frame. Anything else
 * (an audio export, a measuring pass) counts its output time against
 * `editedDuration`.
 */
export function renderRatio(report: ProgressReport, frames: number | undefined, editedDuration: number): number | null {
  if (frames !== undefined) return report.frame === null ? null : Math.max(0, Math.min(1, report.frame / Math.max(1, frames)));
  return report.seconds === null ? null : progressRatio(report.seconds, editedDuration);
}

/**
 * A render's progress from what ffmpeg.wasm emits, as lib/ffmpeg.ts wires it:
 * `log` takes every log line (the stats lines are the only place it gives
 * frames), `progress` every progress event's time (microseconds); each calls
 * `onRatio` with the render's ratio ({@link renderRatio}) when it says one.
 */
export function wasmRenderProgress(
  frames: number | undefined,
  editedDuration: number,
  onRatio: (ratio: number) => void
): { log: (message: string) => void; progress: (time: number) => void } {
  const report = (r: ProgressReport) => {
    const ratio = renderRatio(r, frames, editedDuration);
    if (ratio !== null) onRatio(ratio);
  };
  return {
    log: (message) => {
      const stats = statsReport(message);
      if (stats) report(stats);
    },
    progress: (time) => report({ frame: null, seconds: progressSeconds(time) }),
  };
}
