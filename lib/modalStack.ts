/**
 * The modal dialogs open now (components/ModalDialog.tsx), oldest first.
 * Only the newest keeps focus in and answers Escape; the desktop menus stand
 * down while any is open, and are told when that changes
 * (hooks/useDesktopMenuState.ts), as a modal coming or going moves no store
 * state they'd otherwise notice.
 */

const open: object[] = [];
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of [...listeners]) listener();
}

/** Note `dialog` as open, the newest, until the function returned is called (once its panel has gone). */
export function openModal(dialog: object): () => void {
  open.push(dialog);
  changed();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    const at = open.indexOf(dialog);
    if (at >= 0) open.splice(at, 1);
    changed();
  };
}

/** Whether `dialog` is the newest open, the one that has the keyboard. */
export function isTopModal(dialog: object): boolean {
  return open.length > 0 && open[open.length - 1] === dialog;
}

/** Call `listener` whenever a modal opens or closes. Returns the unsubscribe. */
export function onModalsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
