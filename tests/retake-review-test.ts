/**
 * The retake review's UI decisions (components/retakes/reviewModel.ts): word
 * marks, the before/after preview, wording, focus fallbacks, telling undo and
 * redo from fresh edits, and the keyboard map.
 */
import type { Word } from "../lib/types";
import {
  buildRetakeMarks,
  buildRetakePreview,
  historyStep,
  previewRoleText,
  retakeAtOrAfter,
  retakeConfidence,
  retakeKeyAction,
  retakeReasonMessage,
  returnedRetake,
  type RetakeKeyContext,
} from "../components/retakes/reviewModel";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** Words from a script: `|` is a long pause, `@N` switches speaker, `~` deletes the next word. */
function script(text: string): Word[] {
  const words: Word[] = [];
  let t = 0;
  let speaker = 0;
  let deleteNext = false;
  for (const tok of text.split(/\s+/).filter(Boolean)) {
    if (tok === "|") {
      t += 1.5;
      continue;
    }
    if (tok === "~") {
      deleteNext = true;
      continue;
    }
    const m = /^@(\d+)$/.exec(tok);
    if (m) {
      speaker = Number(m[1]);
      continue;
    }
    words.push({ id: words.length + 1, text: tok, start: t, end: t + 0.3, speaker, deleted: deleteNext });
    deleteNext = false;
    t += 0.38;
  }
  return words;
}

async function main() {
  const { useEditorStore, registerAutosaveScheduler, selectRetakeSuggestions } = await import(
    "../lib/store"
  );
  registerAutosaveScheduler(() => {});
  const store = useEditorStore;

  const words = script(
    "So yeah I I think so. | Today we talk about. | Today we talk about pricing. So the the plan is simple."
  );
  store.getState().setWords(words);
  const suggestions = selectRetakeSuggestions(store.getState());
  assert(suggestions.map((s) => s.kind).join() === "stutter,retake,stutter", "fixture kinds");
  const [stutter, retake, stutter2] = suggestions;
  const text = (id: number) => words.find((w) => w.id === id)!.text;

  // --- Marks -----------------------------------------------------------------
  const marks = buildRetakeMarks(suggestions, retake.id);
  for (const s of suggestions) {
    for (const id of s.cutWordIds) {
      const m = marks.get(id);
      assert(m && m.role === "cut" && m.id === s.id, `cut mark for ${text(id)}`);
      assert(m.active === (s.id === retake.id), "only the focused suggestion is active");
    }
  }
  // Kept takes are marked for the focused suggestion only.
  assert(stutter.keepWordIds.every((id) => !marks.has(id) || marks.get(id)!.role === "cut"), "idle keep unmarked");
  const keepMarks = retake.keepWordIds.map((id) => marks.get(id));
  assert(keepMarks.every((m) => m && m.role === "keep" && m.active), "focused keep marked");
  assert(keepMarks[0]!.edge === "start" && keepMarks[keepMarks.length - 1]!.edge === "end", "keep run edges");
  assert(marks.get(stutter.cutWordIds[0])!.edge === "both", "one-word run has both edges");
  // A word one suggestion cuts and another keeps shows as cut.
  const overlap = buildRetakeMarks(
    [{ ...stutter, keepWordIds: [...stutter.keepWordIds, stutter2.cutWordIds[0]] }, stutter2],
    stutter.id
  );
  assert(overlap.get(stutter2.cutWordIds[0])!.role === "cut", "cut wins over keep");
  assert(buildRetakeMarks(suggestions, null).size === suggestions.reduce((n, s) => n + s.cutWordIds.length, 0), "no focus, cut words only");

  // --- Preview ---------------------------------------------------------------
  const p = buildRetakePreview(words, stutter);
  assert(p.runs.map((r) => r.role).join() === "context,cut,keep,context", `runs: ${p.runs.map((r) => r.role)}`);
  assert(previewRoleText(p, "context") === "So yeah think so.", `context: ${previewRoleText(p, "context")}`);
  assert(previewRoleText(p, "cut") === "I" && previewRoleText(p, "keep") === "I", "cut / keep text");
  assert(!p.leading, "nothing before the context");
  assert(!p.trailing, "context stops at the end of the sentence");
  // A sentence start leaves out the sentence before; the limit earns an ellipsis.
  const mid = buildRetakePreview(words, stutter2);
  assert(previewRoleText(mid, "context") === "So plan is simple.", `context: ${previewRoleText(mid, "context")}`);
  assert(!mid.leading, "no ellipsis at a sentence start");
  const run = script("We packed up and then we we drove to the coast and back");
  const runPreview = buildRetakePreview(run, selectRetakeSuggestions({ words: run, dismissedRetakeIds: [] })[0]);
  assert(runPreview.leading && runPreview.trailing, "ellipses where the limit cut context short");
  assert(previewRoleText(runPreview, "context") === "up and then drove to the", `context: ${previewRoleText(runPreview, "context")}`);

  // Long cuts keep their start and end around an ellipsis; long takes end in one.
  const long = buildRetakePreview(words, retake, { context: 2, maxCut: 3, maxKeep: 3 });
  const cutRun = long.runs.find((r) => r.role === "cut")!;
  assert(cutRun.words.length === 3 && cutRun.words[1] === null, "cut elided in the middle");
  const keepRun = long.runs.find((r) => r.role === "keep")!;
  assert(keepRun.words.length === 3 && keepRun.words[2] === null, "keep elided at the end");
  assert(long.runs[long.runs.length - 1].role === "keep", "no context after an elided take");
  // A take that ends its sentence doesn't run on into the next one.
  const whole = buildRetakePreview(words, retake);
  assert(whole.runs[whole.runs.length - 1].role === "keep" && !whole.trailing, "no next sentence after the take");

  // Context skips cut words and stops at another speaker.
  const turn = script("@1 Hello there. @0 Well ~ um we we go now");
  const repeat = selectRetakeSuggestions({ words: turn, dismissedRetakeIds: [] })[0];
  assert(repeat, "repeat in second turn");
  const tp = buildRetakePreview(turn, repeat);
  assert(previewRoleText(tp, "context") === "Well go now", `context: ${previewRoleText(tp, "context")}`);
  assert(!tp.runs.some((r) => r.words.some((w) => w?.text === "um")), "cut words aren't context");
  assert(!tp.runs.some((r) => r.words.some((w) => w?.text === "there.")), "no context from another speaker");

  // --- Wording ---------------------------------------------------------------
  assert(retakeReasonMessage({ code: "repeated-word", phrase: "I", count: 2 }).key === "retakes.reasonRepeatedTwice", "twice");
  const thrice = retakeReasonMessage({ code: "repeated-phrase", phrase: "so we", count: 3 });
  assert(thrice.key === "retakes.reasonRepeated" && thrice.params.count === 3, "count");
  assert(retakeReasonMessage({ code: "partial-word", text: "th-", phrase: "the" }).params.text === "th-", "partial");
  assert(retakeReasonMessage({ code: "restart", phrase: "so the main", text: "so the main thing," }).key === "retakes.reasonRestart", "restart");
  assert(retakeReasonMessage({ code: "retake", phrase: "Today", count: 2, similarity: 1 }).key === "retakes.reasonRetakeTwice", "retake twice");
  assert(retakeConfidence(0.9) === "high" && retakeConfidence(0.8) === "high", "high");
  assert(retakeConfidence(0.6) === "medium" && retakeConfidence(0.59) === "low", "medium / low");

  // --- Focus -----------------------------------------------------------------
  assert(retakeAtOrAfter(suggestions, retake.cutStart)?.id === retake.id, "at");
  assert(retakeAtOrAfter(suggestions, retake.cutStart + 0.01)?.id === stutter2.id, "after");
  assert(retakeAtOrAfter(suggestions, 1e9)?.id === stutter2.id, "past the end: last");
  assert(retakeAtOrAfter([], 0) === null, "none");
  assert(returnedRetake([stutter, stutter2], suggestions)?.id === retake.id, "returned");
  assert(returnedRetake(suggestions, suggestions) === null, "nothing returned");

  // --- Undo / redo vs. fresh edits, on the real store ---------------------------
  const before = store.getState();
  store.getState().acceptRetake(stutter.id);
  const afterCut = store.getState();
  assert(historyStep(before, afterCut) === null, "an accept is a fresh edit");
  store.getState().undo();
  const afterUndo = store.getState();
  assert(historyStep(afterCut, afterUndo) === "undo", "undo");
  assert(returnedRetake(selectRetakeSuggestions(afterCut), selectRetakeSuggestions(afterUndo))?.id === stutter.id, "undo brings it back");
  store.getState().redo();
  assert(historyStep(afterUndo, store.getState()) === "redo", "redo");
  store.getState().undo();
  store.getState().deleteWords([words[words.length - 1].id]);
  assert(historyStep(afterUndo, store.getState()) === null, "an edit after undo is fresh, not a redo");
  assert(historyStep(store.getState(), store.getState()) === null, "no change");

  // --- Keys ------------------------------------------------------------------
  const ctx = (over: Partial<RetakeKeyContext> = {}): RetakeKeyContext => ({
    target: "other",
    hasSelection: false,
    popupOpen: false,
    ...over,
  });
  const key = (k: string, over: Partial<{ shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; repeat: boolean }> = {}) => ({
    key: k,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...over,
  });
  const cases: Array<[ReturnType<typeof key>, RetakeKeyContext, string | null]> = [
    [key("j"), ctx(), "next"],
    [key("J"), ctx(), "next"], // Caps Lock
    [key("J", { shiftKey: true }), ctx(), null],
    [key("ArrowRight"), ctx(), "next"],
    [key("k"), ctx(), "prev"],
    [key("ArrowLeft"), ctx({ target: "review" }), "prev"],
    [key("a"), ctx(), "cut"],
    [key("Enter"), ctx(), "cut"],
    [key("Enter"), ctx({ target: "review" }), "cut"],
    [key("Enter"), ctx({ target: "control" }), null],
    [key("Backspace"), ctx(), "cut"],
    [key("Delete"), ctx({ hasSelection: true }), null],
    [key("Delete"), ctx({ hasSelection: true, target: "review" }), "cut"],
    [key("d"), ctx(), "skip"],
    [key("p"), ctx(), "play-original"],
    [key("P", { shiftKey: true }), ctx(), "play-result"],
    [key("Escape"), ctx(), "close"],
    [key("Escape"), ctx({ hasSelection: true }), null],
    [key("Escape"), ctx({ popupOpen: true }), null],
    [key("a"), ctx({ target: "typing" }), null],
    [key("j"), ctx({ target: "popup" }), null],
    [key("z", { metaKey: true }), ctx(), null],
    [key("a", { ctrlKey: true }), ctx(), null],
    [key(" "), ctx(), null],
    [key("s"), ctx(), null],
    [key("j", { repeat: true }), ctx(), "next"],
    [key("a", { repeat: true }), ctx(), null],
    [key("d", { repeat: true }), ctx(), null],
  ];
  for (const [e, c, want] of cases) {
    const got = retakeKeyAction(e, c);
    assert(got === want, `${e.key}${e.shiftKey ? "+shift" : ""} on ${c.target}: want ${want}, got ${got}`);
  }

  console.log("retake-review-test: ok");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
