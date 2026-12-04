/**
 * Which of the desktop Clip menu's items (electron/menu.ts) would act on the
 * editor as it stands, and the speed its Speed items act on, so that an item
 * is on exactly when clicking it would do something and Speed ticks what's
 * playing now.
 *
 * Decided by the click's own code, not restated: each item's action is
 * `runClipAction` (./timeline/clipActions.ts), run dry against stand-ins for
 * the store's actions. Those change nothing; each notes whether the store's
 * would have done something, and answers as the store's would where the
 * click reads an answer. The store applies each range command as the pure
 * edit in lib/rangeOps.ts says (lib/store/rangeSlice.ts), which is null when
 * it would change nothing; the others act whenever the click calls them, as
 * it only does once it has found something for them to act on. An item is
 * on when its click would reach one that acts: what `runClipAction` returns
 * isn't the test (a Delete whose restore would change nothing still says it
 * acted). A store action with no stand-in is never called for real: the dry
 * run stops there, and the item is left on for the click to decide
 * (tests/clip-menu-test.ts holds every item to what its click does). Speed
 * is the timeline's context menu's for the same range: offered where it
 * offers it, ticked where it ticks (./timeline/timelineMenu.ts).
 */
import {
  copyRangeToStart,
  deleteRange,
  duplicateRange,
  moveRangeToStart,
  pauseAfterRange,
  rangeSpeed,
  rangeVolume,
  restoreRange,
  type RangeEdit,
} from "@/lib/rangeOps";
import type { EditorState } from "@/lib/store";
import type { TrackRange } from "@/lib/trackRange";
import type { ClipMenuAction, ClipShortcuts } from "@/types/rescript-desktop";
import { contextMenuState } from "./contextMenuState";
import { clipShortcuts } from "./menuShortcuts";
import { actionRange, runClipAction, selectionDeleteKind } from "./timeline/clipActions";
import { timelineMenu } from "./timeline/timelineMenu";

/** Every Clip menu item, by its action, in the menu's order (a record, so one left out doesn't compile). */
const MENU_ITEMS: Record<ClipMenuAction, true> = {
  split: true,
  "add-pause": true,
  "add-marker": true,
  "mark-in": true,
  "mark-out": true,
  "select-clip": true,
  "trim-start": true,
  "trim-end": true,
  duplicate: true,
  "move-to-start": true,
  "copy-to-start": true,
  "speed-0.5": true,
  "speed-0.75": true,
  "speed-1": true,
  "speed-1.25": true,
  "speed-1.5": true,
  "speed-2": true,
  "play-range": true,
  "play-around": true,
  delete: true,
};

/** The Clip menu's items' actions. */
export const CLIP_MENU_ITEMS = Object.keys(MENU_ITEMS) as ClipMenuAction[];

/** What the Clip menu draws from the editor. */
export interface ClipMenuState {
  /** The items that would act now, in the menu's order. */
  enabled: ClipMenuAction[];
  /** The speed they'd change plays at, for Speed's tick: null when mixed, or when there's no Speed to offer. */
  speed: number | null;
}

/** A dry run calling a store action it has no stand-in for. */
class DryRunEscape extends Error {}

/** Store actions a dry run has met without a stand-in, each reported once. */
const reported = new Set<string>();

type Op = (s: EditorState, range: TrackRange) => RangeEdit | null;

/**
 * The store's actions `runClipAction` can reach, none changing anything,
 * each calling `acted` when the store's would have done something. A range
 * command acts on the range passed (else the selection) unless its edit is
 * null, and answers so; the others act when called.
 */
function standIns(s: EditorState, acted: () => void): Partial<EditorState> {
  const range = (op: Op, passed: TrackRange | undefined) => {
    const target = passed ?? s.timeRange;
    const acts = target !== null && op(s, target) !== null;
    if (acts) acted();
    return acts;
  };
  const does = () => {
    acted();
  };
  const yes = () => {
    acted();
    return true;
  };
  const id = () => {
    acted();
    return 0;
  };
  return {
    deleteTimeRange: (r) => range(deleteRange, r),
    restoreTimeRange: (r) => range(restoreRange, r),
    duplicateTimeRange: (r) => range(duplicateRange, r),
    copyTimeRangeToStart: (r) => range(copyRangeToStart, r),
    moveTimeRangeToStart: (r) => range(moveRangeToStart, r),
    setTimeRangeSpeed: (rate, r) => range((x, t) => rangeSpeed(x, t, rate), r),
    setTimeRangeVolume: (change, r) => range((x, t) => rangeVolume(x, t, change), r),
    addPauseAfterRange: (seconds, r) => range((x, t) => pauseAfterRange(x, t, seconds), r),
    // A marker at the playhead: a new one, or the one already there selected (so with a pause).
    addMarker: id,
    addPause: id,
    splitAt: yes,
    splitInsertion: yes,
    joinInsertions: yes,
    deleteSelectedClip: yes,
    restoreSelectedCut: yes,
    setPauseDuration: does,
    removeInsertion: does,
    trimEdge: does,
    removeSceneBoundary: does,
    deleteWords: does,
    restoreWords: does,
    setWordsVolume: does,
    playWindowed: does,
    editMarkerName: does,
    removeMarker: does,
    setTimeRange: does,
    setSelectedWords: does,
    setSelectedClipIndex: does,
    setSelectedCutIndex: does,
    selectInsertion: does,
    selectMarker: does,
  };
}

/** Whether clicking the item for `action` would do something, by running its click dry on `s`. */
function wouldAct(action: ClipMenuAction, s: EditorState): boolean {
  let acts = false;
  const stand = standIns(s, () => {
    acts = true;
  }) as Record<PropertyKey, unknown>;
  // `s` with its actions swapped for the stand-ins; any other action stops the run.
  const run = new Proxy(s, {
    get(target, key) {
      if (Object.prototype.hasOwnProperty.call(stand, key)) return stand[key];
      const value = (target as unknown as Record<PropertyKey, unknown>)[key];
      if (typeof value !== "function") return value;
      return () => {
        throw new DryRunEscape(String(key));
      };
    },
  });
  try {
    runClipAction(action, run);
    return acts;
  } catch (err) {
    if (!(err instanceof DryRunEscape)) throw err;
    if (!reported.has(err.message)) {
      reported.add(err.message);
      console.warn(`The Clip menu can't tell whether "${action}" would act: it reaches the store's ${err.message}, which has no stand-in. Left on.`);
    }
    return true;
  }
}

const isSpeed = (action: ClipMenuAction) => action.startsWith("speed-");

/**
 * Speed as the timeline's context menu offers it for what the speeds act on
 * (the selection, or what's under the playhead): a range that plays and has
 * sound, and the speed it plays at there. None for a stretch that's all cut:
 * re-speeding one changes the project, and nothing anyone hears.
 */
function speedOffer(s: EditorState): { current: number | null } | null {
  const range = actionRange(s);
  const entry = range ? timelineMenu(contextMenuState(s, { kind: "range" }, range)).find((e) => e.kind === "speed") : undefined;
  return entry?.kind === "speed" ? entry : null;
}

/** Whether the Clip item for `action` would act on the editor as it stands (`s`, not behind a modal). */
export function clipMenuActs(action: ClipMenuAction, s: EditorState): boolean {
  return wouldAct(action, s) && (!isSpeed(action) || speedOffer(s) !== null);
}

/**
 * Clip › …, clicked: the same edit as its key, if the item would be on now,
 * as the menu may have been drawn before something changed. Returns whether
 * it acted. (Not behind a modal: the caller sees to that.)
 */
export function runClipMenuAction(action: ClipMenuAction, s: EditorState): boolean {
  return clipMenuActs(action, s) && runClipAction(action, s);
}

/** The Clip menu's items for the editor as it stands (`s`, not behind a modal: the caller sees to that). */
export function clipMenuState(s: EditorState): ClipMenuState {
  const acting = CLIP_MENU_ITEMS.filter((action) => wouldAct(action, s));
  if (!acting.some(isSpeed)) return { enabled: acting, speed: null };
  const offer = speedOffer(s);
  return offer ? { enabled: acting, speed: offer.current } : { enabled: acting.filter((a) => !isSpeed(a)), speed: null };
}

/** The key each Clip item is on in the editor, the retake review open or not (./menuShortcuts.ts), the menu's items only. */
export function clipMenuKeys(review: boolean): ClipShortcuts {
  const all = clipShortcuts(review);
  const keys: ClipShortcuts = {};
  for (const action of CLIP_MENU_ITEMS) {
    const key = all[action];
    if (key !== undefined) keys[action] = key;
  }
  return keys;
}

/** What `deleteAction` last answered, and the state it answered for. */
let lastDelete: { inputs: readonly unknown[]; action: "delete" | "restore" | null } | null = null;

/**
 * What ⌫ would do to the selection, if anything (`selectionDeleteKind`, and
 * whether it would act: `clipMenuActs`). Worked out again only when the
 * selection or the edit changes, not as the playhead moves: this runs on
 * every store update, every frame while playing.
 */
export function deleteAction(s: EditorState): "delete" | "restore" | null {
  const inputs = [
    s.status, s.selectedMarkerId, s.selectedInsertionId, s.selectedCutIndex, s.selectedClipIndex, s.selectedWordIds,
    s.timeRange, s.words, s.manualCuts, s.insertions, s.speedRegions, s.sceneBoundaries, s.duration,
  ];
  if (lastDelete && lastDelete.inputs.every((v, i) => v === inputs[i])) return lastDelete.action;
  const kind = selectionDeleteKind(s);
  const action = kind && clipMenuActs("delete", s) ? kind : null;
  lastDelete = { inputs, action };
  return action;
}
