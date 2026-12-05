/**
 * Saving and leaving projects: failed saves, leaving while busy, projects
 * deleted while open (here or in another tab), and edits made while a switch
 * loads the next project. Runs the real store, autosave, navigation and sync
 * modules against an in-memory IndexedDB; a second BroadcastChannel plays the
 * other tab.
 */

import type { MessageKey } from "../lib/i18n";
import type { Word } from "../lib/types";
import { createFakeIndexedDb } from "./fakeIndexedDb";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const sampleWords = (): Word[] => [
  { id: 1, text: "hello", start: 0, end: 0.4, speaker: 0, deleted: false },
  { id: 2, text: "world", start: 0.5, end: 1, speaker: 0, deleted: false },
];

async function main() {
  // The browser globals these modules use. BroadcastChannel is Node's own; a
  // bare `window` says "browser" without offering a desktop bridge or storage.
  const g = globalThis as unknown as Record<string, unknown>;
  const idb = createFakeIndexedDb();
  g.indexedDB = idb.factory;
  g.window = {};
  const prompts: string[] = [];
  let answer = true;
  g.confirm = (message: string) => {
    prompts.push(message);
    return answer;
  };
  /** How many questions were asked (a call, so assertions don't narrow it). */
  const asked = () => prompts.length;
  // Failed saves warn on purpose; keep the output to the verdict.
  console.warn = () => {};

  // After the globals: these modules read them as they load.
  const projects = await import("../lib/projects");
  const { useEditorStore } = await import("../lib/store");
  const autosave = await import("../lib/autosave");
  const nav = await import("../lib/projectNavigation");
  const sync = await import("../lib/projectSync");
  const { translate } = await import("../lib/i18n");
  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    translate("en", key, params);

  const store = () => useEditorStore.getState();
  const stored = (id: string) =>
    idb.rows("projects").get(id) as { words: Word[]; name: string } | undefined;

  let loads = 0;
  /** Put a project on screen the way opening one does (fresh media URL), ready to edit. */
  function showProject(projectId: string | null): string {
    loads += 1;
    const file = new File([`media ${loads}`], `take-${loads}.wav`, { type: "audio/wav" });
    useEditorStore.setState({
      status: "ready",
      videoFile: file,
      mediaUrl: `blob:test/${loads}`,
      mediaKind: "audio",
      duration: 2,
      projectId,
      saveError: null,
      homeNotice: null,
      words: sampleWords(),
      speakers: [],
      manualCuts: [],
      sceneBoundaries: [],
      past: [],
      future: [],
    });
    return file.name;
  }

  /** Swap in another file that's still loading (nothing to save yet). */
  function showLoading(): void {
    loads += 1;
    useEditorStore.setState({
      status: "preparing",
      videoFile: new File([`media ${loads}`], `take-${loads}.wav`, { type: "audio/wav" }),
      mediaUrl: `blob:test/${loads}`,
      projectId: null,
      words: [],
    });
  }

  /** Save a fresh project and return its id. */
  async function savedProject(): Promise<string> {
    showProject(null);
    assert((await autosave.flushProjectAutosave()) === "saved", "a new project saves");
    const id = store().projectId;
    assert(id && stored(id), "the editor adopts the new project's id");
    return id;
  }

  // Wherever a project is deleted, a window showing it closes it (as
  // useProjectSession wires up in the app).
  sync.onProjectsDeleted(nav.leaveDeletedProject);
  const otherTab = new BroadcastChannel("rescript-projects");
  const heardByOtherTab: unknown[] = [];
  otherTab.onmessage = (event) => heardByOtherTab.push(event.data);

  // ── Pure helpers ──────────────────────────────────────────────────────────

  assert(
    projects.classifySaveError(new DOMException("full", "QuotaExceededError")) === "quota",
    "a QuotaExceededError means storage is full"
  );
  assert(
    projects.classifySaveError({ name: "NS_ERROR_DOM_QUOTA_REACHED" }) === "quota",
    "so does old Firefox's name for it"
  );
  assert(projects.classifySaveError(new Error("boom")) === "unknown", "anything else is unknown");
  assert(projects.classifySaveError(null) === "unknown", "even no error at all");

  assert(nav.projectBusyTask("preparing") === "preparing", "loading is busy");
  assert(nav.projectBusyTask("transcribing") === "transcribing", "transcribing is busy");
  assert(nav.projectBusyTask("exporting") === "exporting", "exporting is busy");
  for (const status of ["idle", "ready", "error"] as const) {
    assert(nav.projectBusyTask(status) === null, `${status} isn't busy`);
  }

  // ── A failed save is reported, and leaving asks first (#2) ────────────────

  const failing = await savedProject();
  const failingName = store().videoFile?.name ?? "";
  idb.failNextWrite(new DOMException("Quota exceeded", "QuotaExceededError"));
  store().deleteWords([1]);
  assert((await autosave.flushProjectAutosave()) === "failed", "the write fails");
  assert(store().saveError === "quota", "the editor shows storage is full");
  assert(stored(failing)?.words[0].deleted === false, "the aborted write changed nothing");

  // Leaving retries the save; still full, so it asks — and staying stays.
  idb.failNextWrite(new DOMException("Quota exceeded", "QuotaExceededError"));
  answer = false;
  prompts.length = 0;
  assert(!(await nav.goToProjects(t)), "declining keeps the project open");
  assert(
    asked() === 1 && prompts[0] === t("confirm.leaveUnsaved", { name: failingName }),
    "it asked about the unsaved edits"
  );
  assert(store().status === "ready" && store().saveError === "quota", "still open, still unsaved");

  // A retry that goes through clears the indicator, and leaving is quiet again.
  assert((await autosave.flushProjectAutosave()) === "saved", "the retry saves");
  assert(store().saveError === null, "the indicator clears");
  assert(stored(failing)?.words[0].deleted === true, "with the edit that failed before");
  answer = true;
  prompts.length = 0;
  assert(await nav.goToProjects(t), "leaving goes through");
  assert(asked() === 0, "without asking once saved");
  assert(store().status === "idle" && store().saveError === null, "home, nothing left over");

  // Agreeing to leave unsaved leaves.
  await savedProject();
  store().deleteWords([1]);
  idb.failNextWrite(new Error("disk on fire"));
  answer = true;
  prompts.length = 0;
  assert(await nav.goToProjects(t), "leaving unsaved when the user agrees");
  assert(asked() === 1 && store().status === "idle", "after asking");

  // A failed put request (rather than a failed commit) reaches the
  // transaction's onerror before tx.error is set; it's still a full disk.
  await savedProject();
  idb.failNextPut(new DOMException("Quota exceeded", "QuotaExceededError"));
  store().deleteWords([1]);
  assert((await autosave.flushProjectAutosave()) === "failed", "the put fails");
  assert(store().saveError === "quota", "a failed put request still reads as storage full");
  answer = false;
  assert(await nav.goToProjects(t), "the retry succeeds, so leaving doesn't ask");

  // ── Leaving while busy asks first (#4) ────────────────────────────────────

  const busy = await savedProject();
  const busyPrompts = {
    preparing: "confirm.leavePreparing",
    transcribing: "confirm.leaveTranscribing",
    exporting: "confirm.leaveExporting",
  } as const;
  for (const [status, key] of Object.entries(busyPrompts) as [
    keyof typeof busyPrompts,
    MessageKey,
  ][]) {
    useEditorStore.setState({ status });
    answer = false;
    prompts.length = 0;
    assert(!nav.canLeaveProject(t), `${status}: declining stays`);
    assert(prompts[0] === t(key), `${status}: says what leaving would cancel`);
    assert(!(await nav.goToProjects(t)), `${status}: the projects home waits`);
    assert(store().status === status && store().projectId === busy, `${status}: still open`);
    assert(
      (await nav.openProjectHere("elsewhere", { name: "Other", t })) === "cancelled",
      `${status}: so does opening another project`
    );
    assert(store().projectId === busy, `${status}: nothing was opened`);
  }
  answer = true;
  prompts.length = 0;
  useEditorStore.setState({ status: "ready" });
  assert(nav.canLeaveProject(t) && asked() === 0, "ready: no question");
  useEditorStore.setState({ status: "exporting" });
  assert(await nav.goToProjects(t), "agreeing cancels the export and leaves");
  assert(asked() === 1 && store().status === "idle", "after one question");
  assert(await nav.goToProjects(t), "already home: nothing to do");

  // ── Deleted in another tab: closed here, never saved back (#1) ────────────

  const doomed = await savedProject();
  const doomedName = store().videoFile?.name;
  store().deleteWords([2]); // waiting on the debounce…
  const transactionsBefore = idb.transactions();
  // …when the other tab deletes the project and says so.
  idb.rows("projects").delete(doomed);
  idb.rows("meta").delete(doomed);
  otherTab.postMessage({ type: "deleted", ids: [doomed] });
  await tick(20);
  assert(store().status === "idle", "this tab left the deleted project");
  assert(
    store().homeNotice?.kind === "deleted-elsewhere" && store().homeNotice?.name === doomedName,
    "and the projects home says why"
  );
  assert(sync.wasProjectDeleted(doomed), "it's remembered as deleted");
  await tick(600); // well past the debounce
  assert(idb.transactions() === transactionsBefore, "the pending save was dropped, not attempted");
  assert(!stored(doomed), "nothing brought it back");

  // Deleted by a tab whose message never arrived: the save is refused, and
  // the window leaves it just the same.
  const unheard = await savedProject();
  idb.rows("projects").delete(unheard);
  idb.rows("meta").delete(unheard);
  store().deleteWords([1]);
  assert((await autosave.flushProjectAutosave()) === "deleted", "the save is refused");
  assert(!stored(unheard), "nothing was recreated");
  assert(store().status === "idle" && store().homeNotice?.kind === "deleted-elsewhere", "left, with the notice");

  let refused: unknown = null;
  try {
    await projects.putProject({
      id: unheard,
      name: "x.wav",
      mediaKind: "audio",
      duration: 1,
      source: "base",
      transcriptLanguage: "en",
      words: sampleWords(),
      showDeleted: true,
      media: new Blob(["x"]),
      mediaType: "audio/wav",
    });
  } catch (err) {
    refused = err;
  }
  assert(refused instanceof projects.ProjectDeletedError, "putProject won't recreate a deleted id");
  assert(!stored(unheard), "and writes nothing");

  // Leaving finds it deleted: the notice saying why survives the way home.
  const leftBehind = await savedProject();
  idb.rows("projects").delete(leftBehind);
  idb.rows("meta").delete(leftBehind);
  store().deleteWords([1]);
  assert(await nav.goToProjects(t), "leaving goes through");
  assert(store().homeNotice?.kind === "deleted-elsewhere", "and keeps the deleted-elsewhere notice");
  store().setHomeNotice(null);

  // Opened just as it was deleted: the deletion was heard while the open was
  // still loading, so nothing was open to close then. The first save closes it.
  const raced = await savedProject();
  assert(await nav.goToProjects(t), "back home");
  idb.rows("projects").delete(raced);
  idb.rows("meta").delete(raced);
  otherTab.postMessage({ type: "deleted", ids: [raced] });
  await tick(20);
  assert(store().status === "idle" && store().homeNotice === null, "nothing open to close yet");
  showProject(raced); // the open's getProject had already read the record
  store().deleteWords([1]);
  assert((await autosave.flushProjectAutosave()) === "deleted", "the save is refused");
  assert(store().status === "idle", "and the project is closed instead of silently not saving");
  assert(store().homeNotice?.kind === "deleted-elsewhere", "with the notice");
  assert(!stored(raced), "nothing was recreated");
  store().setHomeNotice(null);

  // ── Deleted here (File › Delete All Projects…) ───────────────────────────

  const mine = await savedProject();
  const theirs = await savedProject();
  showProject(mine); // this window is on `mine`
  heardByOtherTab.length = 0;
  await projects.deleteProjects([mine, theirs]);
  await tick(20);
  assert(store().status === "idle", "this window closes its own deleted project");
  assert(store().homeNotice === null, "quietly: it did the deleting");
  assert(!stored(mine) && !stored(theirs), "both are gone");
  assert(
    heardByOtherTab.some(
      (m) =>
        (m as { type?: string }).type === "deleted" &&
        JSON.stringify((m as { ids?: string[] }).ids) === JSON.stringify([mine, theirs])
    ),
    "other tabs hear about both, in one message"
  );

  // Where a deletion happened is remembered for later reports.
  const heard: Array<[string[], string]> = [];
  const stop = sync.onProjectsDeleted((ids, source) => heard.push([ids, source]));
  sync.reportDeletedProject(mine);
  sync.reportDeletedProject("never-heard-of");
  otherTab.postMessage({ type: "deleted", ids: [theirs, "brand-new"] });
  await tick(20);
  stop();
  assert(
    JSON.stringify(heard) ===
      JSON.stringify([
        [[mine], "here"],
        [["never-heard-of"], "elsewhere"],
        [["brand-new"], "elsewhere"],
      ]),
    `deletion sources: ${JSON.stringify(heard)}`
  );

  // ── Edits made while a switch loads the next project (#5) ─────────────────

  const a = await savedProject();
  const b = await savedProject();
  await store().openProject(a);
  useEditorStore.setState({ status: "ready" }); // what the media pipeline does
  const opening = store().openProject(b); // reading B from storage…
  store().deleteWords([2]); // …while A is still on screen
  await opening;
  assert(store().projectId === b, "B is open");
  assert((await autosave.flushProjectAutosave()) === "skipped", "B is still loading");
  assert(stored(a)?.words[1].deleted === true, "A's last edit was saved, to A");
  assert(stored(b)?.words.every((w) => !w.deleted), "and nothing of it landed on B");

  // The same while a first save is still on its way: one project, not two.
  const before = idb.rows("projects").size;
  showProject(null);
  const firstSave = autosave.flushProjectAutosave();
  await tick(); // the project is being created…
  store().deleteWords([1]); // …an edit…
  showLoading(); // …and off to another file before the new id reached the editor
  assert((await firstSave) === "saved", "the first save lands");
  assert((await autosave.flushProjectAutosave()) === "skipped", "the next file is still loading");
  assert(idb.rows("projects").size === before + 1, "the follow-up save joined the new project");
  const created = [...idb.rows("projects").values()].at(-1) as { words: Word[] };
  assert(created.words[0].deleted === true, "with the edit");

  // ── Caption settings are saved per project ────────────────────────────────

  const captioned = await savedProject();
  store().setCaptionsEnabled(true);
  store().applyCaptionPreset("karaoke");
  store().updateCaptionStyle({ size: 11, highlightColor: "#ff00aa" });
  assert((await autosave.flushProjectAutosave()) === "saved", "caption changes save");
  // Loading new media starts it with captions off (and this test's
  // showProject keeps whatever the store holds).
  globalThis.URL.createObjectURL ??= () => "blob:test/new";
  store().loadVideo(new File(["new"], "new.wav", { type: "audio/wav" }));
  assert(store().captions.enabled === false, "new media starts without captions");
  const plain = await savedProject();
  await store().openProject(captioned);
  const restored = store().captions;
  assert(restored.enabled && restored.preset === "karaoke", "captions reopen on, with their preset");
  assert(
    restored.style.size === 11 && restored.style.highlightColor === "#ff00aa",
    "and with their tweaks"
  );
  await store().openProject(plain);
  assert(store().captions.enabled === false, "the other project keeps its own settings");
  // An older save has no captions field at all.
  const legacy = idb.rows("projects").get(plain) as Record<string, unknown>;
  delete legacy.captions;
  await store().openProject(captioned);
  await store().openProject(plain);
  assert(store().captions.preset === "classic", "a save without captions gets the defaults");

  // ── Audio settings and selection volume are saved per project ────────────

  await store().openProject(captioned);
  useEditorStore.setState({ status: "ready" });
  store().setLevelingEnabled(true);
  store().setLevelingAmount(0.4);
  store().setLoudnessTarget("broadcast");
  store().setWordsVolume([store().words[0].id], { gainDb: 0, muted: true });
  assert((await autosave.flushProjectAutosave()) === "saved", "audio changes save");
  await store().openProject(plain);
  assert(!store().audioSettings.leveling.enabled && store().volumeRegions.length === 0, "the other project has none");
  await store().openProject(captioned);
  const audio = store().audioSettings;
  assert(audio.leveling.enabled && audio.leveling.amount === 0.4 && audio.loudnessTarget === "broadcast", "audio settings reopen");
  assert(store().volumeRegions.length === 1 && store().volumeRegions[0].muted, "the mute reopens");
  assert(store().nextVolumeRegionId > store().volumeRegions[0].id, "new regions get fresh ids");
  // `plain` is an older save without either field (deleted above with captions).
  await store().openProject(plain);
  assert(store().audioSettings.loudnessTarget === "off" && store().volumeRegions.length === 0, "a save without audio settings gets the defaults");

  // ── Markers inside pauses and copies across a reopen ──────────────────────
  // Insertion ids start again after the highest one left when a project
  // reopens. A marker that was inside a copy since deleted mustn't end up in
  // whatever new pause is given that copy's id.

  const { baseRange, insertionRange } = await import("../lib/trackRange");
  const marked = await savedProject();
  useEditorStore.setState({ insertions: [], nextInsertionId: 1, markers: [], nextMarkerId: 1 });
  store().addPause(0.45, 0.5);
  assert(store().duplicateTimeRange(baseRange({ start: 0.5, end: 1 })), "a copy, the highest id");
  const copy = store().insertions.find((i) => i.fill.kind === "range")!;
  const inCopy = store().addMarker({ at: copy.at, insertion: copy.id, offset: 0.25 })!;
  assert(store().deleteTimeRange(insertionRange(copy)), "the copy deleted");
  assert((await autosave.flushProjectAutosave()) === "saved", "saved");
  await store().openProject(marked);
  assert(store().nextInsertionId === copy.id, "reopened, the copy's id is free again");
  assert(store().addPause(0.2, 1) === copy.id, "and a new pause gets it");
  const after = store().markers.find((m) => m.id === inCopy);
  assert(after && after.insertion === undefined && after.at === copy.at, "the marker stays where the copy was, not in the new pause");

  // A save from before that left a marker naming an insertion that's gone,
  // and a copy reaching past the end of its two seconds of media.
  const older = idb.rows("projects").get(marked) as Record<string, unknown>;
  older.insertions = [
    { id: 4, at: 0.45, duration: 1, fill: { kind: "pause" } },
    { id: 5, at: 1, duration: 3, fill: { kind: "range", start: 1.5, end: 4.5, rate: 1 } },
    { id: 6, at: 1, duration: 10, fill: { kind: "range", start: 50, end: 60, rate: 1 } },
  ];
  older.markers = [{ id: 1, name: "Gone", at: 0.5, insertion: 7, offset: 0.1 }];
  await store().openProject(marked);
  const copies = store().insertions.filter((i) => i.fill.kind === "range");
  assert(copies.length === 1 && copies[0].fill.kind === "range" && copies[0].fill.end === 2, "copies kept inside the media");
  assert(store().nextInsertionId === 6 && store().markers[0].insertion === undefined, "the marker on the recording");
  store().addPause(0.2, 1);
  store().addPause(1.5, 1);
  assert(store().markers[0].insertion === undefined, "where no new pause takes it in, whatever its id");

  // ── A hand-made save with 100,000 volume regions opens at once ────────────
  // (Uncapped, opening it froze the tab for 93 s.) The first ones open;
  // autosave writes back what's open, and that reopens the same.

  const { MAX_VOLUME_REGIONS } = await import("../lib/audio/regions");
  const heavy = idb.rows("projects").get(marked) as Record<string, unknown>;
  heavy.volumeRegions = Array.from({ length: 100_000 }, (_, i) => ({ id: i + 1, start: i / 10, end: i / 10 + 0.05, gainDb: -6, muted: false }));
  const opening100k = performance.now();
  await store().openProject(marked);
  const openMs = performance.now() - opening100k;
  assert(store().volumeRegions.length === MAX_VOLUME_REGIONS && openMs < 2000, `opened capped, in ${openMs.toFixed(0)} ms`);
  useEditorStore.setState({ status: "ready" });
  assert((await autosave.flushProjectAutosave()) === "saved", "saved back");
  const written = idb.rows("projects").get(marked) as { volumeRegions: unknown[] };
  assert(written.volumeRegions.length === MAX_VOLUME_REGIONS, "autosave writes what's open");
  const reopenedRegions = JSON.stringify(store().volumeRegions);
  await store().openProject(marked);
  assert(JSON.stringify(store().volumeRegions) === reopenedRegions, "and it reopens the same");

  otherTab.close();
  console.log("ALL PROJECT SAVE TESTS PASSED");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
