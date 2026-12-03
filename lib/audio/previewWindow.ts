/**
 * Where the preview renders first after a change of clean-up settings (or
 * on opening a project): a window around the playhead. Rendering the whole
 * recording takes ~25 s per 10 minutes in the browser; a 30 s window takes a
 * second or two, so the change is heard right where the user is listening
 * while the rest renders (hooks/useCleanupPreview.ts).
 */

/** The window's length, seconds. Short enough to render in a second or two, long enough to listen to. */
export const PREVIEW_WINDOW_S = 30;
/** How much of it comes before the playhead: a press of play often starts a little back. */
export const PREVIEW_WINDOW_LEAD_S = 2;

/**
 * The window for playback at `t` in media `duration` seconds long: around
 * `t`, inside the media. Null when the media is short enough that rendering
 * all of it is about as quick.
 */
export function previewWindow(t: number, duration: number): { start: number; end: number } | null {
  if (!(duration > PREVIEW_WINDOW_S * 2)) return null;
  const start = Math.max(0, Math.min(duration - PREVIEW_WINDOW_S, t - PREVIEW_WINDOW_LEAD_S));
  return { start, end: start + PREVIEW_WINDOW_S };
}
