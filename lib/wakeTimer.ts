"use client";

/**
 * A timer that keeps time in a hidden tab. Browsers stop animation frames
 * there and throttle the page's own timers to once a second (or a minute),
 * which made a pause in the preview run long, or a cut play through, when
 * the tab was in the background. A dedicated worker's timers aren't held
 * back like that, so the wake-up comes from one: it posts back when the time
 * is up, and the page handles the message right away. Where a worker can't
 * start, it falls back to the page's own timer.
 */

type Pending = { resolve: () => void };

let worker: Worker | null = null;
let failed = false;
let nextId = 1;
const pending = new Map<number, Pending>();

const SOURCE = `const timers = new Map();
onmessage = (e) => {
  const { id, ms, cancel } = e.data;
  if (cancel) { clearTimeout(timers.get(id)); timers.delete(id); return; }
  timers.set(id, setTimeout(() => { timers.delete(id); postMessage(id); }, ms));
};`;

function timerWorker(): Worker | null {
  if (worker || failed) return worker;
  try {
    const url = URL.createObjectURL(new Blob([SOURCE], { type: "text/javascript" }));
    worker = new Worker(url);
    worker.onmessage = (e: MessageEvent<number>) => {
      const p = pending.get(e.data);
      pending.delete(e.data);
      p?.resolve();
    };
    worker.onerror = () => {
      failed = true;
      worker = null;
    };
  } catch {
    failed = true;
  }
  return worker;
}

/** Call `fn` in `ms` milliseconds, hidden tab or not; returns the cancel. */
export function wakeAfter(ms: number, fn: () => void): () => void {
  const w = typeof Worker === "function" ? timerWorker() : null;
  if (!w) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  }
  const id = nextId++;
  pending.set(id, { resolve: fn });
  w.postMessage({ id, ms: Math.max(0, ms) });
  return () => {
    if (!pending.delete(id)) return;
    w.postMessage({ id, cancel: true });
  };
}
