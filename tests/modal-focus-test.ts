/**
 * What a modal dialog owes the keyboard (components/modalFocus.ts): which
 * controls Tab stops at, and how Tab and Shift+Tab wrap round at the ends so
 * focus never leaves the dialog. And which open dialog has the keyboard
 * (lib/modalStack.ts): the newest, Escape and focus included, with the
 * desktop menus told whenever one opens or closes.
 * Run: bun tests/modal-focus-test.ts
 */
import { tabStops, tabTarget, type TabCandidate } from "../components/modalFocus";
import { isTopModal, onModalsChange, openModal } from "../lib/modalStack";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

type Control = TabCandidate & { id: string };

function control(id: string, extra: Partial<TabCandidate> = {}): Control {
  return { id, tabIndex: 0, disabled: false, rendered: true, ...extra };
}
const radio = (id: string, name: string, checked = false, extra: Partial<TabCandidate> = {}) =>
  control(id, { radio: { name, checked }, ...extra });
const ids = (controls: Control[]) => tabStops(controls).map((c) => c.id).join(",");

// --- Tab stops ---------------------------------------------------------------

assert(ids([control("close"), control("tab"), control("export")]) === "close,tab,export", "in document order");
assert(ids([control("a"), control("skipped", { tabIndex: -1 }), control("b")]) === "a,b", "a negative tabindex is out");
assert(ids([control("a"), control("off", { disabled: true }), control("b")]) === "a,b", "disabled controls are out");
assert(ids([control("a"), control("hidden", { rendered: false })]) === "a", "hidden controls are out");
assert(ids([]) === "", "nothing to stop at");

{
  // One stop per radio group: its checked radio, wherever it sits.
  const group = [radio("mp4", "format"), radio("webm", "format", true), control("next")];
  assert(ids(group) === "webm,next", `the checked radio: ${ids(group)}`);
  // With none checked, the group's first.
  assert(ids([radio("a", "size"), radio("b", "size"), control("next")]) === "a,next", "none checked: the first");
  // Groups are by name; unnamed radios each stand alone.
  const two = [radio("x1", "x", true), radio("x2", "x"), radio("y1", "y"), radio("y2", "y", true)];
  assert(ids(two) === "x1,y2", `each group once: ${ids(two)}`);
  assert(ids([radio("u1", ""), radio("u2", "")]) === "u1,u2", "unnamed radios are their own stops");
  // A checked radio that can't be reached doesn't stand for its group.
  const hiddenChecked = [radio("a", "g", true, { rendered: false }), radio("b", "g")];
  assert(ids(hiddenChecked) === "b", `a hidden checked radio: ${ids(hiddenChecked)}`);
}

// --- Wrapping round ----------------------------------------------------------

assert(tabTarget(3, 2, false) === 0, "Tab from the last stop: the first");
assert(tabTarget(3, 0, true) === 2, "Shift+Tab from the first stop: the last");
assert(tabTarget(3, -1, true) === 2, "Shift+Tab from the dialog itself: the last");
assert(tabTarget(3, 1, false) === null && tabTarget(3, 1, true) === null, "in the middle: the browser's own move");
assert(tabTarget(3, -1, false) === null, "Tab from the dialog itself: the browser moves in to the first");
assert(tabTarget(1, 0, false) === 0 && tabTarget(1, 0, true) === 0, "a single stop keeps focus");
assert(tabTarget(0, -1, false) === "stay" && tabTarget(0, -1, true) === "stay", "no stops: focus stays put");

// --- Which dialog has the keyboard ------------------------------------------

{
  let heard = 0;
  const stop = onModalsChange(() => heard++);
  /** How many times the menus have been told (read fresh each time). */
  const changes = () => heard;
  const exportDialog = {};
  const bundleDialog = {};
  assert(!isTopModal(exportDialog), "none open: none has it");
  const closeExport = openModal(exportDialog);
  assert(isTopModal(exportDialog) && changes() === 1, "one open: it has the keyboard, and the menus hear");
  const closeBundle = openModal(bundleDialog);
  assert(isTopModal(bundleDialog) && !isTopModal(exportDialog) && changes() === 2, "a second on top: the newest has it");
  closeBundle();
  assert(isTopModal(exportDialog) && changes() === 3, "closed: back to the one under it");
  closeBundle();
  assert(isTopModal(exportDialog) && changes() === 3, "closing twice changes nothing");
  // Closing out of order (an older one first) leaves the newest with it.
  const closeAgain = openModal(bundleDialog);
  closeExport();
  assert(isTopModal(bundleDialog) && !isTopModal(exportDialog), "the older one gone: the newest keeps it");
  closeAgain();
  assert(!isTopModal(bundleDialog) && changes() === 6, "all closed");
  stop();
  const close = openModal({});
  close();
  assert(changes() === 6, "unsubscribed: not told");
}

console.log("ALL MODAL FOCUS TESTS PASSED");
