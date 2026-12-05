/**
 * The app's Save and Open panels and its alerts, as the menu needs them on
 * macOS: which of them has the keys, if any, so Edit's Undo and Redo are the
 * built-in roles in a panel (they act on its fields) and off in an alert
 * (nothing to undo there). ./appMenu.ts asks. Hides:
 * - where the panels come from. Every Save and Open panel shown for a
 *   window is a sheet on it, whoever shows it: the dialog API given the
 *   window (`showSavePanel`), Electron for a download, Chromium for an
 *   <input type="file">. AppKit tells the window as each begins and ends
 *   (Electron's `sheet-begin` and `sheet-end`). Given no window, the dialog
 *   API shows a free-standing panel, which `showSavePanel` counts;
 * - which sheet has the keys: the one attached to the key window, or with
 *   none of the app's windows key, to the main one (the window AppKit keeps
 *   in front for the app, which its sheet doesn't take that from; Electron's
 *   `focus` and `blur` follow it on macOS), as long as that window isn't in
 *   the Dock: a minimized window's sheet waits, hidden, until the window is
 *   back. AppKit shows one sheet per window at a time: one asked for while
 *   another is up waits for it to end. A window that closes takes its
 *   sheets with it, ended or not;
 * - which sheets are alerts: the page's alert() and confirm() (Electron's
 *   own `-run-dialog` listener shows them) and the shell's message boxes
 *   (`showMessageBox`). AppKit doesn't say what a sheet is, so an alert is
 *   never left for it to queue behind another sheet: the alert waits here
 *   until AppKit has no sheet on its window (`sheetAttached`) and is shown
 *   then, so its sheet begins inside the call that shows it. A sheet that
 *   begins inside such a call is that alert; every other one is a panel,
 *   whatever else was asked for meanwhile, and in whatever order AppKit
 *   tells of it. A page's waiting alert goes when Electron cancels the
 *   page's dialogs (its renderer gone; a navigation can't commit while the
 *   page waits in its confirm()) or the page goes. The shell's is shown
 *   free-standing when its window can't be seen (in the Dock, hidden, not
 *   shown yet), where a sheet would wait unseen, as Electron's modal box
 *   knows, or closes first. A sheet the About panel took the keys from
 *   still counts: AppKit doesn't tell the app;
 * - the menu as an alert takes the keys: redrawn at once (`redrawNow`), so
 *   no key reaches the menu as it was drawn for the page behind the alert
 *   (Edit's history, Clip's bare keys). A free-standing alert is modal right
 *   inside the call on macOS, where nothing can redraw the menu until it's
 *   answered, so it's redrawn before.
 * No runtime import of "electron" here: tests/electron-panels-test.ts
 * drives it with fakes, under plain Bun.
 */
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";

/** What has the keys instead of a page: a Save or Open panel (fields to undo in), or an alert (none). */
export type KeysHolder = "panel" | "alert";

/** What a window is to the tracking (Electron's BrowserWindow). */
export interface PanelWindow {
  on(event: "sheet-begin", listener: () => void): unknown;
  on(event: "sheet-end", listener: () => void): unknown;
  on(event: "closed", listener: () => void): unknown;
}

/**
 * A page (Electron's WebContents): Electron's own `-run-dialog` listener
 * shows its alert() and confirm(). (Electron's types declare `on` for its
 * public events only; `prependListener` takes any.)
 */
export interface PanelPage {
  listeners(event: "-run-dialog"): unknown[];
  removeAllListeners(event: "-run-dialog"): unknown;
  prependListener(event: "-run-dialog", listener: (...args: unknown[]) => void): unknown;
  /** Electron cancels a page's dialogs as its renderer goes or a navigation commits. */
  prependListener(event: "-cancel-dialogs", listener: () => void): unknown;
  once(event: "destroyed", listener: () => void): unknown;
}

/** The app (Electron's `app`), which tells of windows and pages as they come and of focus as it moves. */
export interface PanelApp<W, P> {
  on(event: "browser-window-created", listener: (event: unknown, win: W) => void): unknown;
  on(event: "browser-window-focus", listener: (event: unknown, win: W) => void): unknown;
  on(event: "browser-window-blur", listener: (event: unknown, win: W) => void): unknown;
  on(event: "web-contents-created", listener: (event: unknown, page: P) => void): unknown;
}

/** The panels shown here (Electron's `dialog`). */
export interface PanelDialogs<W> {
  showSaveDialog(win: W, options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  showSaveDialog(options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  showMessageBox(win: W, options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
  showMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
}

export interface PanelDeps<W extends PanelWindow, P extends PanelPage> {
  app: PanelApp<W, P>;
  dialog: PanelDialogs<W>;
  /** The window a page is in, if any (Electron's `BrowserWindow.fromWebContents`). */
  windowOf: (page: P) => W | null;
  /**
   * Whether AppKit has a sheet attached to `win` now: on macOS
   * `BrowserWindow.isEnabled()` is false exactly then (it's
   * `[window attachedSheet] == nil`). Never elsewhere, which shows no sheets.
   */
  sheetAttached: (win: W) => boolean;
  /** Whether `win` can be seen, to show a sheet on: not minimized, hidden or not shown yet. */
  onScreen: (win: W) => boolean;
  /** Who has the keys may have changed: redraw the menu, once focus has settled. */
  onChange: () => void;
  /** Redraw the menu now: an alert takes the keys (see the module's note). */
  redrawNow: () => void;
  /** Run `fn` once the native call running now is over (`setImmediate`). */
  later: (fn: () => void) => void;
}

export interface Panels<W> {
  /**
   * What of the app's panels and alerts has the keys (see the module's
   * note), `focused` being the app's key window (null when none of its
   * windows is): null when none does.
   */
  holder(focused: W | null): KeysHolder | null;
  /** The Save panel: a sheet on `win`, free-standing without one. */
  showSavePanel(win: W | null, options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  /**
   * A message box: a sheet on `win` once AppKit has no other sheet on it;
   * free-standing (modal) without one, or when `win` can't be seen.
   */
  showMessageBox(win: W | null, options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
}

/** An alert waiting for AppKit to have no sheet on its window. */
interface WaitingAlert<P> {
  /** Show it, as a sheet on its window. */
  show: () => unknown;
  /** For a page's alert, the page that asked. */
  page?: P;
  /** For the shell's: its window closed first. */
  orphaned?: () => void;
}

/**
 * Track the app's panels and alerts. Call it before any window or page
 * exists, so none is missed.
 */
export function watchPanels<W extends PanelWindow, P extends PanelPage>(deps: PanelDeps<W, P>): Panels<W> {
  const { app, dialog, windowOf, sheetAttached, onScreen, onChange, redrawNow, later } = deps;
  /** Each window's sheets that began and haven't ended, the one attached first. */
  const sheets = new WeakMap<W, KeysHolder[]>();
  /** Each window's alerts waiting to be shown, in the order asked for. */
  const waiting = new Map<W, WaitingAlert<P>[]>();
  /** The window an alert is being shown for, inside the call that shows it. */
  let alertingOn: W | null = null;
  /** Whether that alert's sheet has begun. */
  let alertBegan = false;
  /**
   * The main window: the last to get `focus` and not `blur` or close since.
   * AppKit never keeps a window in the Dock as the main one, so a sheet
   * there never counts, in whatever order the trip there and back is told.
   */
  let main: W | null = null;
  /** Free-standing Save panels open. */
  let freePanels = 0;
  /** Free-standing alerts up. */
  let freeAlerts = 0;

  /** Show an alert for `win`, which AppKit has no sheet on: a sheet that begins in `show` is that alert. */
  const showAlert = (win: W, show: () => unknown): void => {
    sheets.delete(win);
    alertingOn = win;
    alertBegan = false;
    try {
      show();
    } finally {
      alertingOn = null;
    }
    if (alertBegan) redrawNow();
  };

  /** Show `win`'s waiting alerts, in order, while AppKit has no sheet on it. */
  const release = (win: W): void => {
    const queue = waiting.get(win);
    while (queue?.length && !sheetAttached(win)) showAlert(win, queue.shift()!.show);
    if (queue?.length === 0) waiting.delete(win);
  };

  /** Show an alert for `win` once AppKit has no sheet on it: now, if it has none and no alert waits before it. */
  const ask = (win: W, alert: WaitingAlert<P>): void => {
    const queue = waiting.get(win);
    if (queue) queue.push(alert);
    else if (sheetAttached(win)) waiting.set(win, [alert]);
    else showAlert(win, alert.show);
  };

  /** A page's waiting alerts go with it. */
  const dropAlertsOf = (page: P): void => {
    for (const [win, queue] of waiting) {
      const left = queue.filter((alert) => alert.page !== page);
      if (left.length > 0) waiting.set(win, left);
      else waiting.delete(win);
    }
  };

  /** A free-standing alert, up until what `show` returns settles. */
  const freeAlert = <T>(show: () => Promise<T>): Promise<T> => {
    freeAlerts++;
    redrawNow();
    let shown: Promise<T>;
    try {
      shown = show();
    } catch (err) {
      shown = Promise.reject(err);
    }
    return shown.finally(() => {
      freeAlerts--;
      onChange();
    });
  };

  app.on("browser-window-created", (_event, win) => {
    win.on("sheet-begin", () => {
      const isAlert = alertingOn === win;
      if (isAlert) alertBegan = true;
      const up = sheets.get(win) ?? [];
      up.push(isAlert ? "alert" : "panel");
      sheets.set(win, up);
      onChange();
    });
    win.on("sheet-end", () => {
      sheets.get(win)?.shift();
      onChange();
      // The sheet AppKit had waiting next is attached by the time the call
      // that ended this one is over: the alerts here go once there's none.
      if (waiting.has(win)) later(() => release(win));
    });
    // Gone, with whatever sheets it had up (destroyed, it ends none of them).
    win.on("closed", () => {
      if (main === win) main = null;
      const orphans = waiting.get(win) ?? [];
      waiting.delete(win);
      for (const alert of orphans) alert.orphaned?.();
      onChange();
    });
  });
  app.on("browser-window-focus", (_event, win) => {
    main = win;
    onChange();
  });
  app.on("browser-window-blur", (_event, win) => {
    if (main === win) main = null;
    onChange();
  });
  // The page's alert() and confirm(): Electron's own listener, added as the
  // page is made (before this event), shows each as a message box on the
  // page's window. It runs from here instead, once that window has no sheet.
  // With no such listener (an Electron that shows them some other way),
  // they're left be.
  app.on("web-contents-created", (_event, page) => {
    const electronShows = page.listeners("-run-dialog");
    if (electronShows.length === 0) return;
    page.removeAllListeners("-run-dialog");
    page.prependListener("-run-dialog", (...args) => {
      const show = (): Promise<unknown> =>
        Promise.all(
          electronShows.map((electronShow) => {
            try {
              return typeof electronShow === "function" ? Reflect.apply(electronShow, page, args) : undefined;
            } catch (err) {
              return Promise.reject(err);
            }
          })
        ).catch((err: unknown) => console.warn("A page's dialog couldn't be shown.", err));
      const win = windowOf(page);
      if (win) ask(win, { show, page });
      else void freeAlert(show);
    });
    page.prependListener("-cancel-dialogs", () => dropAlertsOf(page));
    page.once("destroyed", () => dropAlertsOf(page));
  });

  const showMessageBox = (win: W | null, options: MessageBoxOptions): Promise<MessageBoxReturnValue> => {
    if (!win || !onScreen(win)) return freeAlert(() => dialog.showMessageBox(options));
    return new Promise((resolve, reject) => {
      ask(win, {
        show: () => {
          // Its window went to the Dock (or was hidden) while it waited.
          if (!onScreen(win)) return void showMessageBox(null, options).then(resolve, reject);
          try {
            dialog.showMessageBox(win, options).then(resolve, reject);
          } catch (err) {
            reject(err);
          }
        },
        orphaned: () => later(() => void showMessageBox(null, options).then(resolve, reject)),
      });
    });
  };

  return {
    holder(focused) {
      if (freeAlerts > 0) return "alert";
      if (!focused && freePanels > 0) return "panel";
      const win = focused ?? main;
      if (!win || !sheetAttached(win)) return null;
      // A sheet attached unseen can't be told for an alert: a panel, so a
      // real one is never left with Undo off.
      return sheets.get(win)?.[0] ?? "panel";
    },
    async showSavePanel(win, options) {
      if (win) {
        // A sheet on macOS, which its window tells of; a dialog that takes
        // the window's focus elsewhere. Redrawn either way.
        onChange();
        try {
          return await dialog.showSaveDialog(win, options);
        } finally {
          onChange();
        }
      }
      freePanels++;
      onChange();
      try {
        return await dialog.showSaveDialog(options);
      } finally {
        freePanels--;
        onChange();
      }
    },
    showMessageBox,
  };
}
