/**
 * How a desktop media job's failure reaches the renderer (lib/nativeMedia.ts):
 * the kinds it tells apart — fall back to ffmpeg.wasm, show the error, a full
 * disk — as a result object, never a throw: errors thrown across
 * `ipcMain.handle` arrive as "Error invoking remote method…" strings, which
 * would lose both the kind and the stderr the renderer reports to Sentry.
 */
import { isNoSpace, type RunOutcome } from "./ffmpegRunner";

/** Failure kinds the renderer distinguishes (see lib/nativeMedia.ts). */
export type MediaFailure =
  | "unavailable"
  | "failed"
  | "no-audio"
  | "cancelled"
  | "no-space"
  | "invalid";

export type Fail = { ok: false; code: MediaFailure; detail?: string };

/** A failed ffmpeg run: its kind (a full disk told apart from other failures by its stderr) and its log's tail. */
export function failFromRun(outcome: Extract<RunOutcome, { ok: false }>): Fail {
  const detail = `${outcome.detail}\n${outcome.stderrTail.slice(-4000)}`;
  if (outcome.code === "failed" && isNoSpace(outcome.stderrTail)) {
    return { ok: false, code: "no-space", detail };
  }
  return { ok: false, code: outcome.code, detail };
}

/** A failed file operation: a full disk, or a plain failure. */
export function ioFail(err: unknown): Fail {
  const code = (err as NodeJS.ErrnoException)?.code;
  return {
    ok: false,
    code: code === "ENOSPC" ? "no-space" : "failed",
    detail: err instanceof Error ? err.message : String(err),
  };
}
