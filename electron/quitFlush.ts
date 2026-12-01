/**
 * Saving every window's open project before the app quits.
 *
 * Renderers autosave on a short debounce, and quitting closes their windows
 * without waiting for it. So the first quit is held while every renderer that
 * can save is asked to, and resumes once they've all answered — or once a
 * timeout runs out, so a hung page can't keep the app alive. There's one
 * flush per run of the app: the resumed quit, and any quit after it, goes
 * straight through.
 *
 * Nothing here touches Electron, so it can be tested on its own; main.ts
 * wires it to `before-quit`, IPC and the updater.
 */

export interface QuitFlush {
  /**
   * For `before-quit`. True lets the quit go ahead; false means it was held
   * for the flush (call `event.preventDefault()`), and will be resumed with
   * the `quit` callback once the flush is done.
   */
  beforeQuit(): boolean;
  /**
   * Flush now (at most once), ahead of a quit started some other way — such
   * as installing an update — which then goes straight through. Never rejects.
   */
  flush(): Promise<void>;
}

/**
 * @param requestFlush Ask the renderers to save; resolves when they're done or
 *   out of time.
 * @param quit Resume the held quit (`app.quit()`).
 */
export function createQuitFlush(
  requestFlush: () => Promise<void>,
  quit: () => void
): QuitFlush {
  let flushing: Promise<void> | null = null;
  let flushed = false;
  let quitHeld = false;

  function flush(): Promise<void> {
    flushing ??= requestFlush()
      .catch(() => undefined)
      .then(() => {
        flushed = true;
        if (quitHeld) quit();
      });
    return flushing;
  }

  return {
    beforeQuit() {
      if (flushed) return true;
      quitHeld = true;
      void flush();
      return false;
    },
    flush,
  };
}

/**
 * Requests to renderers that answer by id: send one to each, then wait for
 * every answer, or `timeoutMs`, whichever comes first.
 */
export function createFlushRequests(timeoutMs: number) {
  let nextId = 0;
  const waiting = new Map<number, () => void>();

  return {
    /**
     * Send a request to each renderer (`send` gets the id it must answer
     * with) and resolve once all have answered or time runs out. A renderer
     * that can't be reached counts as answered.
     */
    request(sends: ReadonlyArray<(id: number) => void>): Promise<void> {
      if (sends.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const ids: number[] = [];
        let remaining = sends.length;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          for (const id of ids) waiting.delete(id);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        for (const send of sends) {
          const id = ++nextId;
          ids.push(id);
          waiting.set(id, () => {
            waiting.delete(id);
            remaining -= 1;
            if (remaining === 0) finish();
          });
          try {
            send(id);
          } catch {
            waiting.get(id)?.();
          }
        }
      });
    },
    /** A renderer answered request `id`; anything else (or a late answer) is ignored. */
    answer(id: unknown): void {
      if (typeof id === "number") waiting.get(id)?.();
    },
  };
}
