/**
 * Saving every window's open project before the app quits.
 *
 * Renderers autosave on a short debounce, and quitting closes their windows
 * without waiting for it. So the first quit is held while every renderer that
 * can save is asked to, and resumes once they've all answered — or once a
 * timeout runs out, so a hung page can't keep the app alive. If a window
 * couldn't save its edits (storage full, say), the user is asked before they
 * are thrown away; declining cancels the quit, and the next quit flushes
 * again. Once a quit is let through, any quit after it goes straight through.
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
   * Flush now, ahead of a quit started some other way — such as installing an
   * update. Resolves true when that quit may go ahead (it then goes straight
   * through), false when edits couldn't be saved and the user chose to stay.
   * Never rejects.
   */
  flush(): Promise<boolean>;
}

/**
 * @param requestFlush Ask the renderers to save; resolves when they're done or
 *   out of time — false if any of them answered that its edits aren't saved.
 * @param quit Resume the held quit (`app.quit()`).
 * @param confirmQuitUnsaved Ask whether to quit anyway when edits weren't
 *   saved; resolves true to quit. While it's asking, the app goes on (a
 *   flush or quit meanwhile waits for the same answer).
 */
export function createQuitFlush(
  requestFlush: () => Promise<boolean>,
  quit: () => void,
  confirmQuitUnsaved: () => Promise<boolean>
): QuitFlush {
  let flushing: Promise<boolean> | null = null;
  let approved = false;
  let quitHeld = false;

  /** Saved, or the user chose to lose the edits; staying when the question couldn't even be asked. */
  async function mayQuit(saved: boolean): Promise<boolean> {
    if (saved) return true;
    try {
      return await confirmQuitUnsaved();
    } catch {
      return false;
    }
  }

  function flush(): Promise<boolean> {
    if (approved) return Promise.resolve(true);
    flushing ??= requestFlush()
      // A renderer that failed to answer has nothing we could ask about.
      .catch(() => true)
      .then(mayQuit)
      .then((go) => {
        flushing = null;
        approved = go;
        return go;
      });
    return flushing;
  }

  return {
    beforeQuit() {
      if (approved) return true;
      if (!quitHeld) {
        quitHeld = true;
        void flush().then((go) => {
          quitHeld = false;
          if (go) quit();
        });
      }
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
  const waiting = new Map<number, (saved: boolean) => void>();

  return {
    /**
     * Send a request to each renderer (`send` gets the id it must answer
     * with) and resolve once all have answered or time runs out: false if any
     * answered that its edits aren't saved. A renderer that can't be reached,
     * or doesn't answer in time, counts as saved — there's nothing to ask about.
     */
    request(sends: ReadonlyArray<(id: number) => void>): Promise<boolean> {
      if (sends.length === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const ids: number[] = [];
        let remaining = sends.length;
        let allSaved = true;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          for (const id of ids) waiting.delete(id);
          resolve(allSaved);
        };
        const timer = setTimeout(finish, timeoutMs);
        for (const send of sends) {
          const id = ++nextId;
          ids.push(id);
          waiting.set(id, (saved) => {
            waiting.delete(id);
            if (!saved) allSaved = false;
            remaining -= 1;
            if (remaining === 0) finish();
          });
          try {
            send(id);
          } catch {
            waiting.get(id)?.(true);
          }
        }
      });
    },
    /**
     * A renderer answered request `id`; anything else (or a late answer) is
     * ignored. Only an explicit `saved === false` counts as unsaved edits.
     */
    answer(id: unknown, saved?: unknown): void {
      if (typeof id === "number") waiting.get(id)?.(saved !== false);
    },
  };
}
