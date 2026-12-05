/**
 * The retake review's store actions: accept / dismiss / accept all / restore,
 * focus movement, undo and redo, and the preview window handed to playback.
 */
import type { Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function script(text: string): Word[] {
  const words: Word[] = [];
  let t = 0;
  for (const tok of text.split(/\s+/).filter(Boolean)) {
    if (tok === "|") {
      t += 1.5;
      continue;
    }
    words.push({ id: words.length + 1, text: tok, start: t, end: t + 0.3, speaker: 0, deleted: false });
    t += 0.38;
  }
  return words;
}

async function main() {
  // Edits schedule an autosave, which wants IndexedDB; stub the scheduler.
  const { useEditorStore, registerAutosaveScheduler, selectRetakeSuggestions, RETAKE_PREVIEW_PAD_S } =
    await import("../lib/store");
  const { frameSeekTime } = await import("../lib/sequencePlayback");
  registerAutosaveScheduler(() => {});
  const store = useEditorStore;
  const visible = () => selectRetakeSuggestions(store.getState());
  const deletedTexts = () =>
    store
      .getState()
      .words.filter((w) => w.deleted)
      .map((w) => w.text)
      .join(" ");

  const words = script(
    "I I think so. | Today we talk about. | Today we talk about pricing. So the the plan is simple."
  );
  store.getState().setWords(words);

  // Three suggestions, in transcript order; selector is referentially stable.
  const initial = visible();
  assert(initial.length === 3, `expected 3 suggestions, got ${initial.length}`);
  assert(visible() === initial, "selector is memoized");
  assert(initial.map((r) => r.kind).join() === "stutter,retake,stutter", "kinds");

  // Opening focuses the first one.
  store.getState().openRetakeReview();
  assert(store.getState().retakeReview.open, "open");
  assert(store.getState().retakeReview.activeId === initial[0].id, "focus first");

  // Accept the first: its words go, focus moves on, one undo step.
  const pastBefore = store.getState().past.length;
  store.getState().acceptRetake(initial[0].id);
  assert(deletedTexts() === "I", `accepted stutter, deleted: ${deletedTexts()}`);
  assert(store.getState().past.length === pastBefore + 1, "one undo step");
  assert(visible().length === 2, "two left");
  assert(store.getState().retakeReview.activeId === initial[1].id, "focus moved to next");

  // Undo brings the suggestion back; redo removes it again.
  store.getState().undo();
  assert(deletedTexts() === "", "undo restored");
  assert(visible().length === 3, "suggestion back after undo");
  store.getState().redo();
  assert(visible().length === 2, "gone again after redo");

  // Dismiss the retake: nothing is deleted, it's hidden, focus moves on.
  store.getState().dismissRetake(initial[1].id);
  assert(deletedTexts() === "I", "dismiss deletes nothing");
  assert(visible().length === 1 && visible()[0].id === initial[2].id, "dismissed hidden");
  assert(store.getState().retakeReview.activeId === initial[2].id, "focus after dismiss");
  // Dismissed suggestions stay hidden across unrelated edits.
  store.getState().deleteWords([words[words.length - 1].id]);
  assert(!visible().some((r) => r.id === initial[1].id), "dismissal survives edits");
  store.getState().undo();

  // Accept all takes the visible ones only, in one undo step.
  const before = store.getState().past.length;
  store.getState().acceptAllRetakes();
  assert(store.getState().past.length === before + 1, "accept all is one step");
  assert(deletedTexts() === "I the", `accept all, deleted: ${deletedTexts()}`);
  assert(visible().length === 0, "none visible");
  assert(store.getState().retakeReview.activeId === null, "nothing focused");

  // Undismissing shows the retake again; accept it.
  store.getState().undismissRetakes();
  assert(visible().length === 1 && visible()[0].kind === "retake", "undismissed");
  store.getState().acceptRetake(visible()[0].id);
  assert(deletedTexts() === "I Today we talk about. the", `retake cut: ${deletedTexts()}`);

  // Restore brings every cut retake back in one step.
  const beforeRestore = store.getState().past.length;
  store.getState().restoreRetakes();
  assert(deletedTexts() === "", `restored: ${deletedTexts()}`);
  assert(store.getState().past.length === beforeRestore + 1, "restore is one step");

  // Unrelated manual deletions are not "retakes" to restore.
  store.getState().deleteWords([words.find((w) => w.text === "simple.")!.id]);
  store.getState().restoreRetakes();
  assert(deletedTexts() === "simple.", "restore leaves other cuts");

  // Unknown ids are ignored.
  const steps = store.getState().past.length;
  store.getState().acceptRetake("nope");
  store.getState().dismissRetake("nope");
  assert(store.getState().past.length === steps, "unknown id is a no-op");

  // Preview: a window with context around the suggestion; "result" skips the cut.
  let played = 0;
  let paused = 0;
  const media = {
    currentTime: 0,
    duration: 100,
    paused: true,
    play() {
      played++;
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      paused++;
      this.paused = true;
    },
  };
  store.setState({ videoEl: media as unknown as HTMLMediaElement, duration: 100 });
  const target = visible()[0];
  store.getState().previewRetake(target.id, "result");
  const p = store.getState().retakePreview;
  assert(p && p.id === target.id && p.mode === "result", "preview set");
  assert(Math.abs(p.start - Math.max(0, target.cutStart - RETAKE_PREVIEW_PAD_S)) < 1e-9, "preview start");
  assert(Math.abs(p.end - (target.keepEnd + RETAKE_PREVIEW_PAD_S)) < 1e-9, "preview end");
  assert(p.skip.length === 1 && p.skip[0].start === target.cutStart && p.skip[0].end === target.keepStart, "skip");
  assert(media.currentTime === frameSeekTime(p.start) && played === 1, "seeked (on the frame holding its start) and playing");
  assert(store.getState().retakeReview.activeId === target.id, "preview focuses");
  store.getState().stopRetakePreview();
  assert(store.getState().retakePreview === null && paused === 1, "stop pauses");
  store.getState().previewRetake(target.id);
  assert(store.getState().retakePreview?.skip.length === 0, "original mode has no skip");
  store.getState().seekTo(3);
  assert(store.getState().retakePreview === null, "seeking ends the preview");

  // Focusing another suggestion stops an audition of this one (and pauses).
  store.getState().undismissRetakes();
  const [first, second] = visible();
  store.getState().previewRetake(first.id);
  const pausesBefore = paused;
  store.getState().setActiveRetake(first.id);
  assert(store.getState().retakePreview?.id === first.id, "same suggestion keeps playing");
  store.getState().setActiveRetake(second.id, { seek: true });
  assert(store.getState().retakePreview === null, "other focus ends the preview");
  assert(paused === pausesBefore + 1 && media.paused, "and pauses the media");

  // Closing and loading another transcript reset the review.
  store.getState().dismissRetake(visible()[0].id);
  store.getState().closeRetakeReview();
  assert(!store.getState().retakeReview.open, "closed");
  store.getState().setWords(script("we we go"));
  assert(store.getState().dismissedRetakeIds.length === 0, "dismissals reset");
  assert(visible().length === 1, "new transcript suggestions");

  console.log("retakes-store-test: ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
