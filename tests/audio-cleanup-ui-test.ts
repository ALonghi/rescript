/**
 * The clean-up tools' UI decisions: what the audio panel leads with once the
 * audio check is folded in (components/audio/cleanupModel.ts), bleeps in the
 * volume readings, rows and transcript marks (audioModel.ts, wordMarks.ts),
 * and "Shorten pauses" in the Tools menu (components/transcriptTools/
 * pauseSettings.ts).
 * Run: bun tests/audio-cleanup-ui-test.ts
 */
import type { AudioCheckItem } from "../lib/audio/audioCheck";
import type { ChannelStats } from "../lib/audio/channelScan";
import type { CleanupStateView } from "../lib/audio/cleanupDerived";
import { DEFAULT_CLEANUP_SETTINGS, type CleanupSettings } from "../lib/audio/cleanupSettings";
import type { PauseNoise } from "../lib/audio/pauseNoise";
import type { VolumeRegion } from "../lib/audio/regions";
import { DEFAULT_AUDIO_SETTINGS, type AudioSettings } from "../lib/audio/settings";
import type { AudioSuggestion } from "../lib/audio/suggestions";
import { translate, UI_LOCALES } from "../lib/i18n";
import type { Word } from "../lib/types";
import { analysisState, audioLead, LISTEN_LEAD_S, processingOn, suggestionCopy, volumeReading, volumeRows } from "../components/audio/audioModel";
import {
  audibleRange,
  cleanupLines,
  clippingAdvice,
  leadItemCopy,
  leadItems,
  MIN_AUDIBLE_S,
  noiseView,
  previewIndicator,
  roomToneAvailable,
  selectLeadItems,
} from "../components/audio/cleanupModel";
import { audioWordClasses, audioWordTitle, levelMarks, volumeMarks } from "../components/audio/wordMarks";
import {
  formatPauseSeconds,
  formatTimeSaved,
  MAX_LONGER_THAN,
  MIN_LONGER_THAN,
  pauseLimits,
  suggestedPauseCount,
} from "../components/transcriptTools/pauseSettings";
import { MIN_PAUSE_TARGET } from "../lib/silences";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const en = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
  translate("en", key, params);

const SAMPLE = { start: 14.62, end: 16.38, levelDb: -39 };
const NOISY: PauseNoise = { sample: SAMPLE, noiseFloorDb: -39, speechLevelDb: -19, digitalSilence: false };
const ALL = [{ start: 0, end: 30 }];

const check = (over: Partial<Record<AudioCheckItem["id"], Partial<AudioCheckItem>>> = {}): AudioCheckItem[] =>
  [
    { id: "loudness", status: "warn", lufs: -28, fix: { tool: "loudnessTarget" } },
    { id: "noise", status: "warn", noiseFloorDb: -39, snrDb: 20, digitalSilence: false, fix: { tool: "denoise", amount: 1 } },
    { id: "channels", status: "warn", liveChannel: 0, gapDb: 51, fix: { tool: "centre" } },
    { id: "clipping", status: "good", clippedChannels: 0, fix: null },
  ].map((item) => ({ ...item, ...(over[item.id as AudioCheckItem["id"]] ?? {}) })) as AudioCheckItem[];

const podcast: AudioSuggestion = { kind: "loudness-target", target: "podcast", currentLufs: -28, changeDb: 12 };
const level: AudioSuggestion = { kind: "level-voice", quietPassages: 2, quietestDb: 6, quietestAt: 3, quietestEnd: 5 };

// --- What the panel leads with ----------------------------------------------

const items = leadItems(check(), [level, podcast], NOISY, ALL);
assert(
  items.map((i) => i.kind).join() === "centre,denoise,level-voice,loudness-target",
  `one side first, then noise, then the suggestions: ${items.map((i) => i.kind).join()}`
);
assert(!items.some((i) => (i as { kind: string }).kind === "loudness"), "the check's loudness finding isn't repeated");
const denoise = items[1];
assert(denoise.kind === "denoise" && denoise.at === SAMPLE.start, "noise names the pause it learned from");
assert(denoise.kind === "denoise" && denoise.listen?.start === SAMPLE.start && denoise.listen.end === SAMPLE.end, "and plays it");

const fixed = check({ noise: { status: "fixed", fix: null }, channels: { status: "fixed", fix: null } });
assert(leadItems(fixed, [], NOISY, ALL).length === 0, "fixed findings take no space");
assert(leadItems(check(), [], { ...NOISY, sample: null }, ALL).every((i) => i.kind !== "denoise"), "no pause, no noise card");
assert(leadItems(check({ channels: { liveChannel: null } }), [], NOISY, ALL)[0].kind === "denoise", "no live side, no centre card");

const centreCopy = leadItemCopy(items[0]);
assert(centreCopy.icon === "centre" && centreCopy.listen === null, "centre: nothing to listen to");
assert(en(centreCopy.title) === "Voice on the left only", `left: ${en(centreCopy.title)}`);
assert(
  leadItemCopy({ kind: "centre", live: 1, fix: { tool: "centre" } }).title === "audio.check.rightTitle",
  "right"
);
const noiseCopy = leadItemCopy(denoise);
assert(en(noiseCopy.body, noiseCopy.bodyParams) === "Learned from the pause at 0:14.", `noise body: ${en(noiseCopy.body, noiseCopy.bodyParams)}`);
assert(en(noiseCopy.action) === "Reduce noise" && noiseCopy.listen === denoise.listen, "noise action and Listen");
assert(JSON.stringify(leadItemCopy(podcast, -28.4)) === JSON.stringify(suggestionCopy(podcast, -28.4)), "suggestions read as before");

// Listening to the pause needs enough of it left in the edit.
assert(audibleRange(SAMPLE, ALL) !== null, "kept: audible");
assert(audibleRange(SAMPLE, [{ start: 0, end: 14.7 }, { start: 16.3, end: 30 }]) === null, "cut to slivers: not");
assert(audibleRange(SAMPLE, [{ start: 0, end: SAMPLE.start + MIN_AUDIBLE_S }]) !== null, "just enough left");
assert(leadItems(check(), [], NOISY, [{ start: 0, end: 10 }]).find((i) => i.kind === "denoise")?.kind === "denoise", "still offered when cut");

assert(!clippingAdvice(check()), "no clipping, no advice");
assert(clippingAdvice(check({ clipping: { status: "warn", clippedChannels: 1 } })), "clipped: advise");

// The lead's state with clean-up on.
const cleanup = (c: Partial<CleanupSettings>): AudioSettings => ({
  ...DEFAULT_AUDIO_SETTINGS,
  cleanup: { ...DEFAULT_CLEANUP_SETTINGS, ...c },
});
assert(!processingOn(DEFAULT_AUDIO_SETTINGS), "nothing on");
assert(processingOn(cleanup({ denoise: { enabled: true, amount: 0.5 } })), "noise reduction counts");
assert(processingOn(cleanup({ clarity: { enabled: true, amount: 0.6 } })) && processingOn(cleanup({ centre: true })), "clarity and centring count");
assert(audioLead("ready", [], cleanup({ centre: true })).kind === "enhanced", "clean-up on: enhanced");
assert(audioLead("ready", items, DEFAULT_AUDIO_SETTINGS).kind === "suggest", "findings lead");

const on: CleanupSettings = {
  clarity: { enabled: true, amount: 0.6 },
  denoise: { enabled: true, amount: 1 },
  centre: true,
  muteFill: "roomTone",
};
assert(
  cleanupLines(on, true, NOISY).map((l) => en(l.key)).join(" · ") === "Voice centered · Noise reduced · Clearer voice",
  "what's on, in processing order"
);
assert(!cleanupLines(on, false, NOISY).some((l) => l.key === "audio.enhanced.centered"), "centring a two-sided recording claims nothing");
assert(
  !cleanupLines(on, true, { ...NOISY, digitalSilence: true }).some((l) => l.key === "audio.enhanced.denoised"),
  "nor does denoising digital silence"
);
assert(cleanupLines(DEFAULT_CLEANUP_SETTINGS, true, NOISY).length === 0, "off: nothing");

// --- The noise section ---------------------------------------------------------

const learned = noiseView(NOISY, ALL);
assert(learned.kind === "learned" && learned.at === SAMPLE.start && learned.listen !== null, "learned, with Listen");
const cutAway = noiseView(NOISY, [{ start: 0, end: 10 }]);
assert(cutAway.kind === "learned" && cutAway.listen === null, "pause cut away: said, not played");
assert(noiseView({ ...NOISY, digitalSilence: true }, ALL).kind === "silent", "digital silence: nothing to remove");
assert(noiseView(null, ALL).kind === "help" && noiseView({ ...NOISY, sample: null }, ALL).kind === "help", "nothing measured: what it does");

// The section splits its line around the time's button: every locale has exactly one.
for (const locale of UI_LOCALES) {
  const parts = translate(locale, "audio.noise.learnedFrom", { time: "{time}" }).split("{time}");
  assert(parts.length === 2, `${locale}: one {time} in audio.noise.learnedFrom`);
}

assert(roomToneAvailable(NOISY), "a pause to loop: room tone offered");
assert(!roomToneAvailable({ ...NOISY, sample: null }) && !roomToneAvailable(null), "nothing to loop");
assert(!roomToneAvailable({ ...NOISY, digitalSilence: true }), "silent pauses: a mute already matches");

// --- The preview render -------------------------------------------------------

assert(previewIndicator({ status: "off", progress: null }) === null, "off: nothing");
assert(previewIndicator({ status: "ready", progress: null }) === null, "ready: nothing");
assert(previewIndicator({ status: "error", progress: null })?.kind === "error", "error");
const starting = previewIndicator({ status: "rendering", progress: 0 });
assert(starting?.kind === "rendering" && starting.progress === null, "just started: spinning, not an empty ring");
const half = previewIndicator({ status: "rendering", progress: 0.5 });
assert(half?.kind === "rendering" && half.progress === 0.5, "progress");
const over = previewIndicator({ status: "rendering", progress: 1.4 });
assert(over?.kind === "rendering" && over.progress === 1, "clamped");
const nan = previewIndicator({ status: "rendering", progress: Number.NaN });
assert(nan?.kind === "rendering" && nan.progress === null, "NaN: unknown");

// --- From the editor's state ----------------------------------------------------

const ONE_SIDED: ChannelStats[] = [
  { rmsDb: -25, peakDb: -4, peakCount: 2, flatFactor: 0 },
  { rmsDb: -76, peakDb: -64, peakCount: 2, flatFactor: 0 },
];
const state: CleanupStateView = {
  audioAnalysis: null,
  audioSettings: DEFAULT_AUDIO_SETTINGS,
  volumeRegions: [],
  words: [],
  manualCuts: [],
  duration: 25,
  mediaKind: "audio",
  channelStats: ONE_SIDED,
};
const fromState = selectLeadItems(state);
assert(fromState.length === 1 && fromState[0].kind === "centre" && fromState[0].live === 0, "one-sided, found from the scan");
assert(selectLeadItems({ ...state }) === fromState, "memoised: the same array for the same inputs");
assert(
  selectLeadItems({ ...state, audioSettings: { ...DEFAULT_AUDIO_SETTINGS, cleanup: { ...DEFAULT_CLEANUP_SETTINGS, centre: true } } }).length === 0,
  "centred: nothing left to lead with"
);

// --- Bleeps -------------------------------------------------------------------

assert(volumeReading({ gainDb: 0, muted: true, bleep: true, mixed: false }).kind === "bleeped", "bleeped");
assert(volumeReading({ gainDb: 0, muted: true, mixed: false }).kind === "muted", "muted");
assert(volumeReading({ gainDb: 0, muted: true, bleep: true, mixed: true }).kind === "mixed", "mixed wins");

function words(n: number): Word[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    text: `w${i + 1}`,
    start: i * 0.5,
    end: i * 0.5 + 0.4,
    speaker: 0,
    deleted: false,
  }));
}
const ws = words(6);
const regions: VolumeRegion[] = [
  { id: 1, start: 0.45, end: 1.45, gainDb: 0, muted: true, bleep: true },
  { id: 2, start: 1.95, end: 2.45, gainDb: 0, muted: true },
];
const rows = volumeRows(regions, ws, ALL);
assert(rows[0].bleep && rows[0].muted && !rows[1].bleep && rows[1].muted, "rows say which mutes are bleeped");

const marks = volumeMarks(ws, regions);
assert(marks.volume.get(2) === "bleeped" && marks.volume.get(3) === "bleeped" && marks.volume.get(5) === "muted", "word marks");
const lifted = { gainsDb: new Float32Array(400).fill(9), hopS: 0.01 };
const levels = levelMarks(ws, lifted, marks.volume);
assert(!levels.has(2) && !levels.has(5) && levels.has(1), "silent words aren't washed by leveling");
const bleepedClasses = audioWordClasses("bleeped", undefined, false, false);
assert(bleepedClasses.span.includes("opacity-50") && bleepedClasses.span.includes("decoration-rose"), "bleeped words fade, rose underline");
assert(audioWordTitle(en, "bleeped", undefined) === "Bleeped", "tooltip");

// --- Shorten pauses -------------------------------------------------------------

const limits = pauseLimits({ longerThan: 1, target: 0.5 });
assert(limits.target.min === MIN_PAUSE_TARGET && limits.target.max === 0.9, `target stays under the threshold: ${limits.target.max}`);
assert(limits.longerThan.min === 0.6 && limits.longerThan.max === MAX_LONGER_THAN, `threshold stays over the target: ${limits.longerThan.min}`);
assert(pauseLimits({ longerThan: 1, target: 0.2 }).longerThan.min === MIN_LONGER_THAN, "never under the shortest threshold");
assert(pauseLimits({ longerThan: 0.7, target: 0.45 }).target.max === 0.6, "no floating-point dust");

assert(formatPauseSeconds(1, "en") === "1.0s" && formatPauseSeconds(0.45, "en") === "0.45s", "steppers read 1.0s, 0.45s");
assert(formatPauseSeconds(1.5, "de").includes("1,5"), "localised decimals");
assert(formatTimeSaved(2.54, "en") === "2.5s", `tenths under ten seconds: ${formatTimeSaved(2.54, "en")}`);
assert(formatTimeSaved(12.4, "en") === "12s", "whole seconds under a minute");
assert(formatTimeSaved(75, "en") === "1:15" && formatTimeSaved(59.7, "en") === "1:00", "then minutes");

// A speaker with 0.5 s breaks and three 2 s pauses: the three are what it offers to shorten.
const speech: Word[] = [];
let t = 0.2;
for (let i = 0; i < 20; i++) {
  speech.push({ id: i + 1, text: `w${i}`, start: t, end: t + 1, speaker: 0, deleted: false });
  t += 1 + (i % 6 === 5 ? 2 : 0.5);
}
assert(suggestedPauseCount(speech, t, []) === 3, `long pauses at the speaker's own settings: ${suggestedPauseCount(speech, t, [])}`);
assert(suggestedPauseCount([], 10, []) === 0, "no transcript: not offered");

// Listen plays the quietest passage itself, from just before it to just after.
{
  const listen = suggestionCopy(level).listen;
  assert(listen?.start === 3 - LISTEN_LEAD_S && listen.end === 5 + LISTEN_LEAD_S, `listen ${JSON.stringify(listen)}`);
}

// A failed extraction isn't "this file has no audio".
assert(analysisState({ audioAnalysis: null, status: "error" }) === "failed", "extraction failed");
assert(analysisState({ audioAnalysis: null, status: "ready" }) === "none", "no audio after preparing");
assert(audioLead("failed", [], DEFAULT_AUDIO_SETTINGS).kind === "failed", "the lead says it failed");

console.log("ALL AUDIO CLEANUP UI TESTS PASSED");
