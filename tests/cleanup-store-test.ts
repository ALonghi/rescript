/**
 * The clean-up tools through the editor store: settings saved with the
 * project, the pause measured for the denoiser, a one-sided recording found
 * from the extraction's scan, the audio check and its one-click fixes, bleeps
 * with undo, shortening pauses, and the request the export gets — all read
 * through lib/audio/cleanupDerived.ts, the selectors preview and export use.
 * Run: bun tests/cleanup-store-test.ts
 */
import type { ChannelStats } from "../lib/audio/channelScan";
import { copyInsertion } from "../lib/insertions";
import type { Word } from "../lib/types";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const SR = 16000;

/**
 * Phrases at `level` dBFS-ish with background hiss at `noiseDb` between them:
 * `words` one per phrase, phrases 2 s long with `gap`-second pauses.
 */
function recording(phrases: number, gap: number, noiseDb: number) {
  let x = 4242;
  const rand = () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 31) - 1;
  const duration = 0.5 + phrases * (2 + gap);
  const pcm = new Float32Array(Math.round(duration * SR));
  const noise = Math.pow(10, noiseDb / 20) * Math.sqrt(3);
  const words: Word[] = [];
  for (let k = 0; k < phrases; k++) {
    const start = 0.5 + k * (2 + gap);
    words.push({ id: k + 1, text: `w${k}`, start, end: start + 2, speaker: 0, deleted: false });
  }
  for (let i = 0; i < pcm.length; i++) {
    const t = i / SR;
    const inWord = words.some((w) => t >= w.start && t < w.end);
    pcm[i] = noise * rand() + (inWord ? 0.06 * Math.sin(2 * Math.PI * 180 * t) : 0);
  }
  return { pcm, words, duration };
}

const ONE_SIDED: ChannelStats[] = [
  { rmsDb: -76, peakDb: -70, peakCount: 30000, flatFactor: 0.2 },
  { rmsDb: -25, peakDb: -4, peakCount: 2, flatFactor: 0 },
];

async function main() {
  const { useEditorStore, registerAutosaveScheduler } = await import("../lib/store");
  const d = await import("../lib/audio/cleanupDerived");
  let saves = 0;
  registerAutosaveScheduler(() => saves++);
  const store = useEditorStore;

  const { pcm, words, duration } = recording(6, 1.6, -45);
  store.setState({ duration, mediaKind: "audio", status: "ready" });
  store.getState().setWords(words);
  store.getState().setAudio(pcm);
  store.getState().setChannelStats(ONE_SIDED);
  const s0 = store.getState();

  // Measured from the transcript's pauses, and memoised.
  // The recording is one-sided: its levels are read back at the live channel's, 6 dB above the downmix.
  const noise = d.selectPauseNoise(s0);
  assert(noise?.sample && Math.abs(noise.noiseFloorDb! - (-45 + 6.02)) < 2, `pause noise ${JSON.stringify(noise)}`);
  assert(d.selectPauseNoise(store.getState()) === noise, "pause noise is memoised");
  assert(d.selectOneSided(s0)?.live === 1, "voice found on the right");

  // Nothing on: no request, the export stays plain.
  assert(d.selectCleanupRequest(s0) === null && d.exportAudioRequestWithCleanup(s0) === undefined, "plain by default");
  // A copy isn't a pause: it plays the recording's own sound, so it brings no room tone and the
  // export stays a plain cut (no measuring, no limiter); a pause does bring it.
  const copied = { ...s0, insertions: [copyInsertion(1, words[3].start, { start: words[0].start, end: words[0].end })] };
  assert(!d.pausesPlayRoomTone(copied) && d.selectCleanupRequest(copied) === null, "a copy alone: no room tone");
  assert(d.exportAudioRequestWithCleanup(copied) === undefined, "a copy alone: a plain export");
  const paused = { ...s0, insertions: [{ id: 1, at: words[3].start, duration: 1, fill: { kind: "pause" as const } }] };
  assert(d.pausesPlayRoomTone(paused) && d.selectCleanupRequest(paused)?.sample, "a pause: room tone, from the sample");

  // The check finds the noise and the one-sided recording, and its fixes switch the tools on.
  const check = d.selectAudioCheck(s0);
  const noiseItem = check.find((i) => i.id === "noise")!;
  const channels = check.find((i) => i.id === "channels")!;
  assert(noiseItem.status === "warn" && noiseItem.fix?.tool === "denoise", `noise finding ${JSON.stringify(noiseItem)}`);
  assert(channels.status === "warn" && channels.fix?.tool === "centre", "one-sided finding");
  const pastBefore = store.getState().past.length;
  const savesBefore = saves;
  store.getState().applyAudioFix(noiseItem.fix!);
  store.getState().applyAudioFix(channels.fix!);
  const s1 = store.getState();
  assert(s1.audioSettings.cleanup.denoise.enabled && s1.audioSettings.cleanup.centre, "fixes applied");
  assert(s1.past.length === pastBefore && saves === savesBefore + 2, "settings, not edits: saved, not undoable");
  assert(d.selectAudioCheck(s1).filter((i) => i.status === "fixed").length === 2, "findings read as fixed");

  const request = d.selectCleanupRequest(s1);
  assert(request?.centreFrom === 1 && request.denoise && request.sample, `request ${JSON.stringify(request)}`);
  assert(d.selectRenderedCleanup(s1) !== null, "the preview has something to render");
  const exported = d.exportAudioRequestWithCleanup(s1);
  assert(exported?.cleanup === request && exported.duration === duration, "export carries the clean-up");

  // The loudness estimate adds what the preview render measured the clean-up doing.
  const { selectLoudness } = await import("../lib/audio/derived");
  const plainLufs = selectLoudness(s1).currentLufs!;
  const savesShift = saves;
  store.getState().setCleanupLoudnessShift(0.6);
  const shiftedLufs = selectLoudness(store.getState()).currentLufs!;
  assert(Math.abs(shiftedLufs - plainLufs - 0.6) < 1e-9, `estimate takes the measured shift (${plainLufs} → ${shiftedLufs})`);
  assert(saves === savesShift, "a measurement isn't saved");
  store.getState().setCleanupLoudnessShift(null);
  assert(selectLoudness(store.getState()).currentLufs === plainLufs, "unknown again: the plain estimate");

  // Clarity on and its amount clamped; no change, no save.
  store.getState().setClarity({ enabled: true, amount: 4 });
  assert(store.getState().audioSettings.cleanup.clarity.amount === 1, "amount clamped");
  const savesNow = saves;
  store.getState().setClarity({ amount: 1 });
  assert(saves === savesNow, "an unchanged setting isn't saved again");

  // Bleep a word: a mute with a tone, one undo step, room tone under it.
  store.getState().setWordsBleeped([3], true);
  const s2 = store.getState();
  assert(s2.volumeRegions.length === 1 && s2.volumeRegions[0].muted && s2.volumeRegions[0].bleep, "bleeped region");
  const fill = d.selectFillCurves(s2);
  assert(fill.roomTone && fill.bleep, "room tone and bleep curves");
  const withFill = d.exportAudioRequestWithCleanup(s2)!;
  assert(withFill.fill?.roomTone && withFill.fill.bleep && withFill.curve, "export carries the fill and the mute");
  store.getState().setMuteFill("silence");
  assert(d.selectFillCurves(store.getState()).roomTone === null, "silence: no room tone");
  assert(d.selectFillCurves(store.getState()).bleep !== null, "the bleep stays");
  store.getState().undo();
  assert(store.getState().volumeRegions.length === 0, "undo takes the bleep off");
  assert(d.selectFillCurves(store.getState()).bleep === null, "and its tone");

  // A pause added to the edit plays room tone whenever there's a sample to
  // loop: the mute fill (silence, here) is about removed sound, not added time.
  store.getState().addPause(words[2].start, 1);
  const s3 = store.getState();
  assert(s3.audioSettings.cleanup.muteFill === "silence", "mutes are filled with silence");
  assert(d.pausesPlayRoomTone(s3), "a pause still plays room tone");
  assert((d.selectPauseTone(s3)(words[2].start) ?? 0) > 0, "at its neighbours' level");
  assert(d.selectCleanupRequest(s3)?.sample, "the request carries the sample to loop");
  const noSample = { ...s3, audioAnalysis: null };
  assert(!d.pausesPlayRoomTone(noSample), "no pause in the recording to loop: silence");
  assert(d.selectPauseTone(noSample)(words[2].start) === null, "no tone level then");
  store.getState().undo();
  assert(store.getState().insertions.length === 0, "undo takes the pause off");

  // Shorten pauses: 1.6 s pauses down to 0.5 s, one undo step, idempotent.
  const before = store.getState().past.length;
  const changed = store.getState().shortenPauses(1.0, 0.5);
  assert(changed === 6, `five interior pauses and the trailing one (the 0.5 s lead-in is under the threshold): ${changed}`);
  assert(store.getState().past.length === before + 1, "one undo step");
  assert(store.getState().shortenPauses(1.0, 0.5) === 0, "nothing left to shorten");

  // Saved with the project, read back leniently.
  const { normalizeAudioSettings } = await import("../lib/audio/settings");
  const saved = JSON.parse(JSON.stringify(store.getState().audioSettings));
  const restored = normalizeAudioSettings(saved);
  assert(JSON.stringify(restored.cleanup) === JSON.stringify(store.getState().audioSettings.cleanup), "round trip");
  assert(normalizeAudioSettings({ leveling: { enabled: true, amount: 0.5 }, loudnessTarget: "off" }).cleanup.denoise.enabled === false,
    "an older project without clean-up opens with it off");

  // A new project starts clean.
  store.getState().reset();
  const fresh = store.getState();
  assert(fresh.channelStats === null && fresh.cleanupPreview.status === "off" && fresh.cleanupLoudnessShiftDb === null,
    "reset clears the scan, the preview and its measurement");
  assert(!fresh.audioSettings.cleanup.denoise.enabled, "reset clears the settings");

  console.log("ALL CLEANUP STORE TESTS PASSED");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
