/** Messages to the main thread, with live progress and partial text coalesced. */
import type { WorkerResponse } from "@/lib/types";

export const post = (msg: WorkerResponse, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(msg, transfer);

/**
 * Live progress / partial-text updates are coalesced onto a timer.
 *
 * Both fire once per decoded token — tens of thousands of times on a long
 * recording — and each one costs a structured clone across the worker
 * boundary plus a store write and a React render on the main thread. For the
 * partial text that clone is of the whole transcript so far, so the cost grows
 * with the transcript and the total work is quadratic: an hour of speech moved
 * hundreds of megabytes of short-lived strings for a preview nobody can read
 * at that rate. 10 updates a second looks identical and is O(n).
 */
const LIVE_POST_INTERVAL_MS = 50;
/**
 * The preview is a "something is happening" affordance pinned above the
 * progress bar, not a readable document — only the last few lines are ever on
 * screen. Sending the tail keeps each message a fixed size no matter how long
 * the recording is.
 */
const PARTIAL_TAIL_CHARS = 550;

let pendingProgress: WorkerResponse | null = null;
let pendingPartial: WorkerResponse | null = null;
let liveTimer: ReturnType<typeof setTimeout> | null = null;

function flushLive() {
  if (liveTimer !== null) {
    clearTimeout(liveTimer);
    liveTimer = null;
  }
  if (pendingProgress) {
    post(pendingProgress);
    pendingProgress = null;
  }
  if (pendingPartial) {
    post(pendingPartial);
    pendingPartial = null;
  }
}

/**
 * Drop queued updates without sending them. Used before a terminal message,
 * which supersedes anything still in flight.
 */
export function cancelLive() {
  if (liveTimer !== null) {
    clearTimeout(liveTimer);
    liveTimer = null;
  }
  pendingProgress = null;
  pendingPartial = null;
}

/** Queue a coalescing update; the newest value for each type wins. */
export function postLive(msg: WorkerResponse) {
  if (msg.type === "partial") pendingPartial = msg;
  else pendingProgress = msg;
  if (liveTimer === null) {
    liveTimer = setTimeout(flushLive, LIVE_POST_INTERVAL_MS);
  }
}

/** Queue the streaming transcript preview, trimmed to its tail. */
export function postPartial(text: string) {
  postLive({
    type: "partial",
    text:
      text.length > PARTIAL_TAIL_CHARS
        ? `…${text.slice(-PARTIAL_TAIL_CHARS)}`
        : text,
  });
}
