/**
 * Poster frames for the project library.
 *
 * Decodes one frame of a video project in an offscreen <video> and encodes a
 * small JPEG data URL. Everything here is best-effort: formats the browser
 * can't decode, missing video tracks and slow seeks all resolve to null, and
 * none of it ever touches (or waits on) a project save.
 */

import { getProject, getProjectMeta, setProjectThumbnail } from "./projects";

const THUMBNAIL_WIDTH = 320;
const THUMBNAIL_QUALITY = 0.7;
/** Where to grab the frame, as a fraction of the duration (skips black intros). */
const SEEK_FRACTION = 0.1;
const TIMEOUT_MS = 10_000;

/** Resolve on `event`, reject on `error` or after `ms`. */
function waitFor(video: HTMLVideoElement, event: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener(event, onEvent);
      video.removeEventListener("error", onError);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(video.error ?? new Error("Video failed to load."));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${event}.`));
    }, ms);
    video.addEventListener(event, onEvent);
    video.addEventListener("error", onError);
  });
}

/**
 * A ~320px-wide JPEG data URL of a frame ~10% into `media`, or null if the
 * browser can't decode it in time. Never throws.
 */
export async function generateVideoThumbnail(media: Blob): Promise<string | null> {
  if (typeof document === "undefined") return null;
  const deadline = Date.now() + TIMEOUT_MS;
  const remaining = () => Math.max(1, deadline - Date.now());

  const url = URL.createObjectURL(media);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  try {
    const loaded = waitFor(video, "loadeddata", remaining());
    video.src = url;
    await loaded;
    if (!video.videoWidth || !video.videoHeight) return null;

    const duration = video.duration;
    const target =
      Number.isFinite(duration) && duration > 0
        ? Math.min(duration * SEEK_FRACTION, Math.max(0, duration - 0.1))
        : 0;
    if (target > 0) {
      const seeked = waitFor(video, "seeked", remaining());
      video.currentTime = target;
      await seeked;
    }

    const width = Math.min(THUMBNAIL_WIDTH, video.videoWidth);
    const height = Math.max(1, Math.round((video.videoHeight * width) / video.videoWidth));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", THUMBNAIL_QUALITY);
    return dataUrl.startsWith("data:image/jpeg") ? dataUrl : null;
  } catch {
    return null;
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** Projects whose thumbnail was made or tried on this page, either way. */
const attempted = new Set<string>();
/** One generation at a time — each decodes a whole video element of its own. */
let queue: Promise<unknown> = Promise.resolve();

/** Wait for a quiet moment, so decoding doesn't compete with the UI. */
function whenIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => resolve(), { timeout: 5_000 });
    } else {
      setTimeout(resolve, 1_000);
    }
  });
}

/**
 * Give a saved video project a library thumbnail if it has none yet: new
 * projects after their first save, older ones the first time the library
 * shows them (or the editor opens them). Jobs run one at a time in idle
 * moments, each project is tried at most once per page, and this never throws.
 *
 * @param media The project's media, when the caller has it in hand; otherwise
 *   it's read back from IndexedDB.
 * @param signal Drops the job if it hasn't started yet (it can be asked again).
 * @returns Whether a thumbnail was saved.
 */
export function ensureProjectThumbnail(
  id: string,
  media?: Blob,
  signal?: AbortSignal
): Promise<boolean> {
  if (typeof window === "undefined" || attempted.has(id) || signal?.aborted) {
    return Promise.resolve(false);
  }
  attempted.add(id);
  let started = false;
  // Forget a job dropped before it ran, synchronously, so an immediate retry
  // (e.g. the library remounting) isn't mistaken for a finished attempt.
  const onAbort = () => {
    if (!started) attempted.delete(id);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const job = queue.then(async () => {
    await whenIdle();
    signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) return false;
    started = true;
    try {
      const meta = await getProjectMeta(id);
      if (!meta || meta.mediaKind !== "video" || meta.thumbnail) return false;
      const blob = media ?? (await getProject(id))?.media;
      if (!blob) return false;
      const thumbnail = await generateVideoThumbnail(blob);
      return thumbnail ? await setProjectThumbnail(id, thumbnail) : false;
    } catch (err) {
      console.warn("Failed to make a project thumbnail.", err);
      return false;
    }
  });
  queue = job;
  return job;
}
