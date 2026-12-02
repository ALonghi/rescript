/**
 * The audio tools through the editor store: the analysis kept from the PCM,
 * leveling and loudness settings, selection volume with undo, suggestions,
 * and the request the export gets — all read through lib/audio/derived.ts,
 * the same selectors preview and export use.
 * Run: bun tests/audio-store-test.ts
 */
import type { Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const SR = 16000;

/** A quiet recording: phrases of noise at `levels` dB, 1.6 s each with 0.4 s pauses; one word per phrase. */
function recording(levels: number[]) {
  let x = 12345;
  const rand = () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 31) - 1;
  const total = levels.length * 2;
  const pcm = new Float32Array(total * SR);
  for (let i = 0; i < pcm.length; i++) {
    const t = i / SR;
    const k = Math.floor(t / 2);
    pcm[i] = t - k * 2 < 1.6 ? 0.02 * Math.pow(10, levels[k] / 20) * rand() : 1e-5 * rand();
  }
  const words: Word[] = levels.map((_, k) => ({
    id: k + 1, text: `w${k}`, start: k * 2, end: k * 2 + 1.6, speaker: 0, deleted: false,
  }));
  return { pcm, words, duration: total };
}

async function main() {
  const { useEditorStore, registerAutosaveScheduler } = await import("../lib/store");
  const derived = await import("../lib/audio/derived");
  let saves = 0;
  registerAutosaveScheduler(() => saves++);
  const store = useEditorStore;

  const { pcm, words, duration } = recording([0, 0, 0, -12, -12, 0, 0, 0]);
  store.setState({ duration, mediaKind: "audio", status: "ready" });
  store.getState().setWords(words);
  store.getState().setAudio(pcm);
  const s0 = store.getState();
  assert(s0.audioAnalysis !== null && s0.audioAnalysis.speechPower.length === duration * 100, "analysis kept, 100 hops/s");

  // Nothing on: preview and export leave the audio alone.
  assert(derived.selectGainCurve(s0) === null, "no curve by default");
  assert(derived.exportAudioRequest(s0) === undefined, "plain export by default");

  // Suggestions find the quiet passage and a target.
  const suggestions = derived.selectAudioSuggestions(s0);
  assert(derived.selectAudioSuggestions(store.getState()) === suggestions, "suggestions are memoised");
  const level = suggestions.find((x) => x.kind === "level-voice");
  assert(level?.kind === "level-voice" && level.quietestAt >= 5 && level.quietestAt < 10, `level-voice ${JSON.stringify(suggestions)}`);
  const target = suggestions.find((x) => x.kind === "loudness-target");
  assert(target?.kind === "loudness-target" && target.target === "podcast", "podcast target for an audio project");

  // Accepting a suggestion switches leveling on; it's a setting, not an edit.
  const pastBefore = store.getState().past.length;
  saves = 0;
  store.getState().applyAudioSuggestion(level);
  const s1 = store.getState();
  assert(s1.audioSettings.leveling.enabled, "leveling on");
  assert(s1.past.length === pastBefore && saves === 1, "settings save but don't add undo steps");
  const curve = derived.selectGainCurve(s1);
  assert(curve !== null, "leveling makes a curve");
  assert(derived.selectGainCurve(store.getState()) === curve, "curve is memoised");
  const passages = derived.selectLevelingPassages(s1);
  assert(passages.some((p) => p.gainDb > 4 && p.start < 10 && p.end > 7), `lifted passage shown: ${JSON.stringify(passages)}`);
  assert(!derived.selectAudioSuggestions(s1).some((x) => x.kind === "level-voice"), "suggestion gone once applied");

  // A quiet passage that's cut away entirely isn't suggested any more.
  store.getState().setLevelingEnabled(false);
  store.getState().deleteWords([4, 5]);
  const afterCut = derived.selectAudioSuggestions(store.getState()).find((x) => x.kind === "level-voice");
  assert(!afterCut, `cut passages aren't suggested: ${JSON.stringify(afterCut)}`);
  store.getState().undo();
  assert(derived.selectAudioSuggestions(store.getState()).some((x) => x.kind === "level-voice"), "restored, suggested again");
  store.getState().setLevelingEnabled(true);

  // Cutting and restoring words doesn't re-level: cut speech never plays, and
  // re-leveling an hour of media on every edit froze the editor for ~1 s.
  const levelingBefore = derived.selectLeveling(store.getState());
  store.getState().deleteWords([7]);
  assert(derived.selectLeveling(store.getState()) === levelingBefore, "a cut keeps the cached leveling");
  store.getState().undo();
  assert(derived.selectLeveling(store.getState()) === levelingBefore, "so does undoing it");
  // The amount only scales it.
  store.getState().setLevelingAmount(0.4);
  const weaker = derived.selectLeveling(store.getState())!;
  const full = levelingBefore!;
  const i = weaker.gainsDb.findIndex((g) => Math.abs(g) > 1);
  assert(i >= 0 && Math.abs(weaker.gainsDb[i] - (full.gainsDb[i] * 0.4) / s1.audioSettings.leveling.amount) < 1e-4, "amount scales the curve");
  store.getState().setLevelingAmount(s1.audioSettings.leveling.amount);

  // The loudness readout moves with leveling and the target.
  store.getState().setLoudnessTarget("podcast");
  const readout = derived.selectLoudness(store.getState());
  assert(readout.currentLufs !== null && readout.targetLufs === -16, `readout ${JSON.stringify(readout)}`);
  assert(Math.abs(readout.changeDb! - (-16 - readout.currentLufs)) < 1e-9, "change = target - current");

  // Amount: clamped, and a new curve.
  store.getState().setLevelingAmount(5);
  assert(store.getState().audioSettings.leveling.amount === 1, "amount clamped");
  assert(derived.selectGainCurve(store.getState()) !== curve, "new amount, new curve");

  // Mute a word: an undoable edit, silent in the curve, kept in the timeline.
  store.getState().setWordsVolume([2], { gainDb: 0, muted: true });
  const s2 = store.getState();
  assert(s2.volumeRegions.length === 1 && s2.volumeRegions[0].muted, "one mute");
  assert(s2.past.length === pastBefore + 1, "one undo step");
  const muted = derived.selectGainCurve(s2)!;
  const { gainAt } = await import("../lib/audio/envelope");
  assert(gainAt(muted, 2.8) === 0, "muted inside the word");
  assert(derived.selectKeepRanges(s2).length === 1, "mute doesn't cut time");
  const request = derived.exportAudioRequest(s2)!;
  assert(request.curve === muted && request.loudnessTarget === -16 && request.duration === duration, "export request carries curve and target");

  // A volume drag that comes back to where it started leaves no undo step.
  const pastAtDrag = store.getState().past.length;
  store.getState().beginGesture();
  store.getState().setWordsVolume([5], { gainDb: 3, muted: false });
  store.getState().setWordsVolume([5], { gainDb: 0, muted: false });
  store.getState().endGesture();
  assert(store.getState().past.length === pastAtDrag, "a no-op drag adds no undo step");
  store.getState().beginGesture();
  store.getState().setWordsVolume([5], { gainDb: 3, muted: false });
  store.getState().endGesture();
  assert(store.getState().past.length === pastAtDrag + 1, "a real drag is one undo step");
  store.getState().undo();

  // Undo / redo.
  store.getState().undo();
  assert(store.getState().volumeRegions.length === 0, "undo removes the mute");
  store.getState().redo();
  assert(store.getState().volumeRegions.length === 1, "redo brings it back");
  const id = store.getState().volumeRegions[0].id;
  store.getState().removeVolumeRegion(id);
  assert(store.getState().volumeRegions.length === 0, "remove");

  // Editing a change by its own range, as the timeline does.
  store.getState().setWordsVolume([3], { gainDb: 6, muted: false });
  const region = store.getState().volumeRegions[0];
  const range = { start: region.start, end: region.end };
  const pastAtRange = store.getState().past.length;
  store.getState().setRangeVolume(range, { gainDb: -4, muted: false });
  let ranged = store.getState().volumeRegions;
  assert(
    ranged.length === 1 && ranged[0].gainDb === -4 && ranged[0].start === range.start && ranged[0].end === range.end,
    `range set in place: ${JSON.stringify(ranged)}`
  );
  assert(store.getState().past.length === pastAtRange + 1, "setting a range is one undo step");
  // A drag through 0 dB removes the region on the way, and still lands on the same range as one step.
  store.getState().beginGesture();
  store.getState().setRangeVolume(range, { gainDb: 0, muted: false });
  assert(store.getState().volumeRegions.length === 0, "0 dB clears the range mid-drag");
  store.getState().setRangeVolume(range, { gainDb: 3, muted: false });
  store.getState().endGesture();
  ranged = store.getState().volumeRegions;
  assert(
    ranged.length === 1 && ranged[0].gainDb === 3 && ranged[0].start === range.start && ranged[0].end === range.end,
    "the drag comes back over the same range"
  );
  assert(store.getState().past.length === pastAtRange + 2, "the drag is one undo step");
  // A pause too, where there are no words to select.
  const pause = { start: 1.65, end: 1.95 };
  store.getState().setRangeVolume(pause, { gainDb: 0, muted: true });
  assert(
    store.getState().volumeRegions.some((r) => r.muted && r.start === pause.start && r.end === pause.end),
    "a pause can be muted by range"
  );
  store.getState().setRangeVolume({ start: 2, end: 2 }, { gainDb: 6, muted: false });
  store.getState().setRangeVolume({ start: Number.NaN, end: 3 }, { gainDb: 6, muted: false });
  assert(store.getState().past.length === pastAtRange + 3, "empty and invalid ranges are ignored");

  // A new file starts clean.
  store.getState().reset();
  const s3 = store.getState();
  assert(!s3.audioSettings.leveling.enabled && s3.volumeRegions.length === 0 && s3.audioAnalysis === null, "reset clears audio state");

  console.log("ALL AUDIO STORE TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
