/**
 * The app's Save and Open panels and its alerts, as the menu needs them on
 * macOS: whether one of the panels has the keys while none of the app's
 * windows does, so Edit's Undo and Redo are the built-in roles, which act
 * on its fields (./appMenu.ts asks). Hides:
 * - where the panels come from. Every Save and Open panel shown for a
 *   window is a sheet on it, whoever shows it: the dialog API given the
 *   window (`showSavePanel`), Electron for a download, Chromium for an
 *   <input type="file">. AppKit tells the window as each begins and ends
 *   (Electron's `sheet-begin` and `sheet-end`). Given no window, the dialog
 *   API shows a free-standing panel, which `showSavePanel` counts;
 * - which sheet has the keys: the one on the main window (the window AppKit
 *   keeps in front for the app, which its sheet doesn't take that from;
 *   Electron's `focus` and `blur` follow it on macOS), as long as that
 *   window isn't in the Dock: a minimized window's sheet waits, hidden,
 *   until the window is back. AppKit shows one sheet per window at a time:
 *   one asked for while another is up waits for it to end. A window that
 *   closes takes its sheets with it, ended or not;
 * - which sheets are alerts, with no field to undo in: the page's alert()
 *   and confirm() (Electron's own `-run-dialog` listener shows them) and the
 *   shell's message boxes (`showMessageBox`, `showMessageBoxSync`). AppKit
 *   begins a sheet inside the call that shows it, so one that begins on a
 *   window while an alert is being shown for it is that alert. An alert
 *   that waits for another sheet begins later and passes for a panel, and
 *   so does a sheet that the About panel took the keys from: AppKit tells
 *   the app about neither.
 * No runtime import of "electron" here: tests/electron-panels-test.ts
 * drives it with fakes, under plain Bun.
 */
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  MessageBoxSyncOptions,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";

/** What a window is to the tracking (Electron's BrowserWindow). */
export interface PanelWindow {
  on(event: "sheet-begin", listener: () => void): unknown;
  on(event: "sheet-end", listener: () => void): unknown;
  on(event: "closed", listener: () => void): unknown;
}

/** A page (Electron's WebContents). */
export interface PanelPage {
  prependListener(event: "-run-dialog", listener: () => void): unknown;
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
  showMessageBoxSync(win: W, options: MessageBoxSyncOptions): number;
  showMessageBoxSync(options: MessageBoxSyncOptions): number;
}

export interface PanelDeps<W extends PanelWindow, P extends PanelPage> {
  app: PanelApp<W, P>;
  dialog: PanelDialogs<W>;
  /** The window a page is in, if any (Electron's `BrowserWindow.fromWebContents`). */
  windowOf: (page: P) => W | null;
  /** What decides whether a panel has the keys changed: redraw the menu, once focus has settled. */
  onChange: () => void;
}

export interface Panels<W> {
  /** Whether one of the app's panels has the keys, when none of its windows does (see the module's note). */
  haveKeys(): boolean;
  /** The Save panel: a sheet on `win`, free-standing without one. */
  showSavePanel(win: W | null, options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  /** A message box: a sheet on `win` (an alert, to the menu), free-standing without one. */
  showMessageBox(win: W | null, options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
  /** The same, waiting for the answer. */
  showMessageBoxSync(win: W | null, options: MessageBoxSyncOptions): number;
}

/** What a sheet is to the menu: a panel has fields to undo in, an alert has none. */
type SheetKind = "panel" | "alert";

/**
 * Track the app's panels. Call it before any window or page exists, so
 * none is missed.
 */
export function watchPanels<W extends PanelWindow, P extends PanelPage>(deps: PanelDeps<W, P>): Panels<W> {
  const { app, dialog, windowOf, onChange } = deps;
  /** Each window's sheets that began and haven't ended, the one up first. */
  const sheets = new WeakMap<W, SheetKind[]>();
  /** How many alerts are being shown for each window right now (inside the calls that show them). */
  const alerting = new WeakMap<W, number>();
  /**
   * The main window: the last to get `focus` and not `blur` or close since.
   * AppKit never keeps a window in the Dock as the main one, so a sheet
   * there never counts, in whatever order the trip there and back is told.
   */
  let main: W | null = null;
  /** Free-standing panels open. */
  let free = 0;

  /** An alert is being shown for `win`: until the result is called (once), a sheet it begins is that alert. */
  const showingAlert = (win: W): (() => void) => {
    alerting.set(win, (alerting.get(win) ?? 0) + 1);
    return () => {
      const left = (alerting.get(win) ?? 1) - 1;
      if (left > 0) alerting.set(win, left);
      else alerting.delete(win);
    };
  };

  app.on("browser-window-created", (_event, win) => {
    win.on("sheet-begin", () => {
      const up = sheets.get(win) ?? [];
      up.push((alerting.get(win) ?? 0) > 0 ? "alert" : "panel");
      sheets.set(win, up);
      onChange();
    });
    win.on("sheet-end", () => {
      sheets.get(win)?.shift();
      onChange();
    });
    // Gone, with whatever sheets it had up (destroyed, it ends none of them).
    win.on("closed", () => {
      if (main === win) main = null;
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
  // The page's alert() and confirm(): Electron's own listener, added before
  // this one, shows each as a message box on the page's window. Run first,
  // so a sheet that begins in that call is known for an alert; done once the
  // call is over (a microtask runs no sooner), whether one began or Electron
  // gave the page no dialog at all.
  app.on("web-contents-created", (_event, page) => {
    page.prependListener("-run-dialog", () => {
      const win = windowOf(page);
      if (win) queueMicrotask(showingAlert(win));
    });
  });

  return {
    haveKeys() {
      if (free > 0) return true;
      return main !== null && sheets.get(main)?.[0] === "panel";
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
      free++;
      onChange();
      try {
        return await dialog.showSaveDialog(options);
      } finally {
        free--;
        onChange();
      }
    },
    showMessageBox(win, options) {
      if (!win) return dialog.showMessageBox(options);
      const done = showingAlert(win);
      try {
        return dialog.showMessageBox(win, options);
      } finally {
        done();
      }
    },
    showMessageBoxSync(win, options) {
      if (!win) return dialog.showMessageBoxSync(options);
      const done = showingAlert(win);
      try {
        return dialog.showMessageBoxSync(win, options);
      } finally {
        done();
      }
    },
  };
}
