/**
 * Retake / repeat / stutter detection (lib/retakes.ts) on realistic
 * transcripts in several languages: what it should catch, and the deliberate
 * repetition, lists and cross-speaker echoes it must leave alone.
 */
import {
  DEFAULT_RETAKE_SETTINGS,
  detectRetakes,
  findRemovedRetakeWordIds,
  findRemovedRetakes,
  getRetakeSuggestions,
  normalizeToken,
  type RetakeSuggestion,
} from "../lib/retakes";
import type { Word } from "../lib/types";

const failures: string[] = [];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** Record a failure and keep going, so one run reports every broken case. */
function check(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    failures.push((e as Error).message);
  }
}

/**
 * Build words from a script. Tokens are split on spaces; markup tokens:
 * - `|`   a long pause (1.5 s) before the next word
 * - `/`   a short pause (0.5 s)
 * - `@N`  the following words are spoken by speaker N
 * - `~`   the next word is already deleted
 * Each word lasts 0.3 s with 0.08 s between words.
 */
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
    if (tok === "/") {
      t += 0.5;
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
    words.push({
      id: words.length + 1,
      text: tok,
      start: t,
      end: t + 0.3,
      speaker,
      deleted: deleteNext,
    });
    deleteNext = false;
    t += 0.38;
  }
  return words;
}

/** Characters as words, like a Chinese transcript tokenized per character. */
function chars(text: string): Word[] {
  return script([...text].filter((c) => c.trim()).join(" "));
}

function texts(words: Word[], ids: number[]): string {
  const byId = new Map(words.map((w) => [w.id, w.text]));
  return ids.map((id) => byId.get(id)).join(" ");
}

function describe(words: Word[], s: RetakeSuggestion[]): string {
  return s
    .map((x) => `${x.kind}(${x.confidence}) cut[${texts(words, x.cutWordIds)}] keep[${texts(words, x.keepWordIds)}]`)
    .join("; ");
}

/** Exactly these cuts (word texts, space-joined), in order. */
function expectCuts(text: string | Word[], cuts: string[], kinds?: string[]): RetakeSuggestion[] {
  let found: RetakeSuggestion[] = [];
  check(() => {
    found = expectCutsOrThrow(text, cuts, kinds);
  });
  return found;
}

function expectCutsOrThrow(text: string | Word[], cuts: string[], kinds?: string[]): RetakeSuggestion[] {
  const words = typeof text === "string" ? script(text) : text;
  const found = detectRetakes(words);
  const got = found.map((s) => texts(words, s.cutWordIds));
  assert(
    JSON.stringify(got) === JSON.stringify(cuts),
    `expected cuts ${JSON.stringify(cuts)}, got ${JSON.stringify(got)}\n  ${describe(words, found)}`
  );
  if (kinds) {
    const k = found.map((s) => s.kind);
    assert(
      JSON.stringify(k) === JSON.stringify(kinds),
      `expected kinds ${JSON.stringify(kinds)}, got ${JSON.stringify(k)}\n  ${describe(words, found)}`
    );
  }
  for (const s of found) {
    assert(s.confidence >= DEFAULT_RETAKE_SETTINGS.minConfidence, `confidence floor: ${s.id}`);
    assert(s.confidence <= 1, `confidence ceiling: ${s.id}`);
    assert(s.cutEnd <= s.keepStart + 1e-9, `cut precedes keep: ${s.id}`);
    assert(s.keepWordIds.length > 0, `keeps something: ${s.id}`);
  }
  return found;
}

function expectNone(text: string | Word[]): void {
  expectCuts(text, []);
}

// --- Normalization ---------------------------------------------------------

assert(normalizeToken("I,") === "i", "strip trailing comma");
assert(normalizeToken("“Hello!”") === "hello", "strip quotes");
assert(normalizeToken("don’t") === "don't", "fold curly apostrophe");
assert(normalizeToken("—") === "", "dash only");
assert(normalizeToken("Größe.") === "größe", "keeps umlauts");

// --- Stutters and immediate repeats (English) -------------------------------

expectCuts("I I think we should ship it.", ["I"], ["stutter"]);
expectCuts("So the the main point is speed.", ["the"], ["stutter"]);
expectCuts("We, we should talk about pricing.", ["We,"], ["stutter"]);
expectCuts("I I I really don't know.", ["I I"], ["stutter"]);
expectCuts("So we, so we decided to rewrite it.", ["So we,"], ["repeat"]);
expectCuts(
  "I think that I think that we need more tests.",
  ["I think that"],
  ["repeat"]
);
expectCuts("It's a it's a good question.", ["It's a"], ["repeat"]);
expectCuts("Can you can you hear me?", ["Can you"], ["repeat"]);
expectCuts("We need to, we need to, we need to fix this.", ["We need to, we need to,"]);
expectCuts("I'm gonna I'm gonna try it.", ["I'm gonna"]);
// Case and punctuation don't matter.
expectCuts("And THE, the results were great.", ["THE,"]);
// A cut-off fragment before the full word.
{
  const found = expectCuts("We need th- the budget by Friday.", ["th-"], ["stutter"]);
  assert(found[0].reason.code === "partial-word", "fragment reason");
  assert(found[0].confidence >= 0.85, "fragments are confident");
}
// Fillers between the copies are ignored for matching and cut along.
expectCuts("I um I think it works.", ["I um"]);
expectCuts("The ... the demo is ready.", ["The ..."]);
// The reason says what repeated and how often.
{
  const [s] = detectRetakes(script("I I I really don't know."));
  assert(s.reason.code === "repeated-word", "reason code");
  assert(s.reason.code === "repeated-word" && s.reason.count === 3, "count 3");
  assert(s.reason.code === "repeated-word" && s.reason.phrase === "I", "phrase");
}
// Kept take, time spans and ids.
{
  const words = script("I I think");
  const [s] = detectRetakes(words);
  assert(s.cutWordIds.join() === "1", "cut id");
  assert(s.keepWordIds.join() === "2", "keep id");
  assert(s.cutStart === words[0].start && s.cutEnd === words[0].end, "cut span");
  assert(s.keepStart === words[1].start, "keep span");
  assert(s.id === "stutter:1-1", `stable id, got ${s.id}`);
}

// --- Intentional repetition is left alone ----------------------------------

expectNone("It was very very good.");
expectNone("No no no, that's not what I meant.");
expectNone("Okay, bye bye everyone!");
expectNone("Thank you, thank you so much.");
expectNone("It's really really important.");
expectNone("Yeah yeah, I know.");
expectNone("Call five five five one two three four.");
expectNone("The code is 4 4 7.");
// Grammatical doubles without a stumble marker.
expectNone("I know that that is hard.");
expectNone("What it is is a simple idea.");
expectNone("Die Frau, die die Zeitung liest.");
expectNone("Nous nous sommes trompés.");
// …but a marked stumble on one is still caught.
expectCuts("I know that, that is hard.", ["that,"]);
// "No. No." is emphasis.
expectNone("No. No. Absolutely not.");

// --- Repeats across speakers are not stutters ------------------------------

expectNone("@0 Are you ready? @1 Ready.");
expectNone("@0 We should go @1 we should go now.");
expectNone("@0 I think @1 I think so too.");

// --- Restarts within a sentence --------------------------------------------

expectCuts(
  "So the main thing, so the main reason we built this is speed.",
  ["So the main thing,"],
  ["restart"]
);
expectCuts(
  "I was going, I was thinking we could try it.",
  ["I was going,"],
  ["restart"]
);
// Without punctuation, a short pause marks the restart…
expectCuts(
  "we want to make / we want to build a better editor",
  ["we want to make"],
  ["restart"]
);
// …or a long enough match does.
expectCuts(
  "and then we went to the and then we went to the store",
  ["and then we went to the"],
  ["repeat"]
);
expectCuts(
  "so what we did was so what we did is rewrite the engine",
  ["so what we did was"],
  ["restart"]
);
// Comparative correlatives share a prefix but aren't restarts.
expectNone("The more you practice the more you learn.");
expectNone("Again and again and again.");
expectNone("Let's go. Let's go!");
// Stand-alone punctuation words (imported subtitles) mark the break too.
expectCuts("I was going — I was thinking we could try it.", ["I was going —"]);
expectCuts(
  "Today we're going to talk about — | Today we're going to talk about pricing.",
  ["Today we're going to talk about —"],
  ["retake"]
);
expectNone("It was — very very good .");
// Phrases that recur legitimately.
expectNone("On the one hand it's cheap, on the other hand it's slow.");
expectNone("I like cats, I like dogs and I like birds.");
expectNone("We tried apples, and we tried pears.");

// --- Retakes across sentences ----------------------------------------------

// A false start, then the full sentence after a pause.
expectCuts(
  "Today we're going to talk about | Today we're going to talk about pricing.",
  ["Today we're going to talk about"],
  ["retake"]
);
// Punctuated false start with a slightly different second take.
expectCuts(
  "Today we're going to talk about. Today we are going to talk about pricing and plans.",
  ["Today we're going to talk about."],
  ["retake"]
);
// Identical full takes: keep the last.
expectCuts(
  "Welcome back to the show. | Welcome back to the show. Let's get started.",
  ["Welcome back to the show."],
  ["retake"]
);
// Three takes: cut both earlier attempts in one suggestion.
{
  const found = expectCuts(
    "So the plan. | So the plan is. | So the plan is to ship on Friday.",
    ["So the plan. So the plan is."],
    ["retake"]
  );
  assert(found[0].reason.code === "retake" && found[0].reason.count === 3, "three takes");
}
// An interjection between takes goes with the earlier attempt.
expectCuts(
  "The new pricing starts in. Sorry. | The new pricing starts in January.",
  ["The new pricing starts in. Sorry."],
  ["retake"]
);
// A take ending in a cut-off word.
expectCuts(
  "We built this for edi— | We built this for editors who hate timelines.",
  ["We built this for edi—"],
  ["retake"]
);
// A fumbled take followed by a reworded one.
expectCuts(
  "The export runs fully on your machine, um, without. | The export runs entirely on your machine without uploading anything.",
  ["The export runs fully on your machine, um, without."],
  ["retake"]
);
// Fillers before the kept take stay with the cut.
expectCuts("Let me show you the. | um | Let me show you the timeline.", ["Let me show you the. um"]);

// Parallel sentences and lists are not retakes.
expectNone("I went to Paris. I went to London.");
expectNone("We need eggs. We need milk. We need bread.");
expectNone("First, open the file. Then, export it.");
// A later, shorter sentence is a new false start, not a retake of the first.
expectNone("So the plan for today is to review the budget and the hiring. So the plan.");
// Different speakers repeating each other.
expectNone("@0 We ship on Friday. @1 We ship on Friday?");
// Too far apart.
expectCuts(
  ["Today we're going to talk about"].join(" ") + " | | | | | | | | Today we're going to talk about pricing.",
  []
);

// --- Deleted words are skipped ---------------------------------------------

{
  // An already-cut stutter yields nothing.
  const words = script("~ I I think");
  assert(detectRetakes(words).length === 0, "deleted stutter skipped");
}
{
  // A deleted word between two copies: the copies now touch.
  const words = script("I ~ really I think");
  const found = detectRetakes(words);
  assert(found.length === 1 && texts(words, found[0].cutWordIds) === "I", "deleted gap");
  assert(!found[0].cutWordIds.includes(2), "deleted word not in cut");
}

// --- Other languages --------------------------------------------------------

// Spanish
expectCuts("Yo yo creo que sí.", ["Yo"]);
expectCuts("Vamos a, vamos a lanzar la versión nueva.", ["Vamos a,"]);
expectNone("Muy muy bien, gracias.");
expectCuts("En en realidad no lo sé.", ["En"]);
expectNone("Sí sí, claro.");
expectCuts(
  "Hoy vamos a hablar de. | Hoy vamos a hablar de los precios.",
  ["Hoy vamos a hablar de."],
  ["retake"]
);
// French
expectCuts("Je je pense que c'est bon.", ["Je"]);
expectCuts("On a, on a décidé de tout réécrire.", ["On a,"]);
expectNone("C'est très très important.");
expectCuts("Un un problème est apparu.", ["Un"]);
expectNone("Vous vous souvenez de lui ?");
expectNone("Non non non, pas du tout.");
expectCuts(
  "Aujourd'hui on va parler du. | Aujourd'hui on va parler du nouveau montage.",
  ["Aujourd'hui on va parler du."],
  ["retake"]
);
// German
expectCuts("Ich ich glaube, das passt.", ["Ich"]);
expectCuts("Wir haben, wir haben das neu gebaut.", ["Wir haben,"]);
expectNone("Das ist sehr sehr gut.");
expectNone("Nein nein, so nicht.");
expectNone("Ja ja, ich weiß.");
expectCuts(
  "Heute zeige ich euch. | Heute zeige ich euch den neuen Export.",
  ["Heute zeige ich euch."],
  ["retake"]
);
// Portuguese
expectCuts("Eu eu acho que sim.", ["Eu"]);
expectNone("Muito muito obrigado.");
expectNone("Não não, tudo bem.");
expectCuts(
  "Hoje vamos falar sobre. | Hoje vamos falar sobre os preços.",
  ["Hoje vamos falar sobre."],
  ["retake"]
);
// Swedish
expectCuts("Jag jag tror att det funkar.", ["Jag"]);
expectNone("Det är mycket mycket bra.");
expectNone("Nej nej, inte alls.");
expectNone("Tack tack!");
expectCuts(
  "Idag ska vi prata om. | Idag ska vi prata om priserna.",
  ["Idag ska vi prata om."],
  ["retake"]
);

// Chinese, one token per character.
expectCuts(chars("我我觉得这个不错。"), ["我"], ["stutter"]);
// Reduplication is a word, not a stutter.
expectNone(chars("我们慢慢来，看看效果。"));
expectNone(chars("妈妈说谢谢。"));
// Retakes are compared character by character.
expectCuts(
  script("今天我们来讲一下。 | 今天我们来讲一下新的导出功能。"),
  ["今天我们来讲一下。"],
  ["retake"]
);
expectCuts(
  [...chars("今天我们来讲。"), ...chars("今天我们来讲一下导出。")].map((w, i, all) => ({
    ...w,
    id: i + 1,
    start: i < 7 ? w.start : all[6].end + 1.5 + (w.start - all[7].start),
    end: i < 7 ? w.end : all[6].end + 1.8 + (w.start - all[7].start),
  })),
  ["今 天 我 们 来 讲 。"],
  ["retake"]
);
// Multi-character tokens repeated: a stutter.
expectCuts("这个 这个 问题 很 重要", ["这个"]);
// Intentional Chinese repeats.
expectNone("谢谢 谢谢 大家");
expectNone("好的 好的");
expectNone("对 对 对");
// Different Chinese segments that share a start but are a list.
expectNone(script("我喜欢 猫。 我喜欢 狗。 我喜欢 鸟。"));

// --- A realistic recording --------------------------------------------------

{
  const words = script(
    [
      "Hey everyone, um, welcome back.",
      "| Today I want to show you how. |",
      "Today I want to show you how we cut a video by editing text.",
      "So the the first thing you do is, uh, drop in a file.",
      "It's really really fast, because because everything runs on your machine.",
      "| We never upload. | We never upload anything.",
      "@1 That's very cool. @0 Thanks!",
    ].join(" ")
  );
  const found = detectRetakes(words);
  const cuts = found.map((s) => texts(words, s.cutWordIds));
  assert(
    JSON.stringify(cuts) ===
      JSON.stringify(["Today I want to show you how.", "the", "because", "We never upload."]),
    `realistic recording: ${describe(words, found)}`
  );
  // Suggestions don't overlap and come in transcript order.
  const seen = new Set<number>();
  let last = -Infinity;
  for (const s of found) {
    assert(s.cutStart >= last, "ordered");
    last = s.cutStart;
    for (const id of s.cutWordIds) {
      assert(!seen.has(id), "no overlap");
      seen.add(id);
    }
  }
  // Ids are unique.
  assert(new Set(found.map((s) => s.id)).size === found.length, "unique ids");

  // Accepting them all leaves nothing to suggest, and "restore" finds them.
  const cutIds = new Set(found.flatMap((s) => s.cutWordIds));
  const edited = words.map((w) => (cutIds.has(w.id) ? { ...w, deleted: true } : w));
  assert(detectRetakes(edited).length === 0, `nothing left: ${describe(edited, detectRetakes(edited))}`);
  const removed = findRemovedRetakes(edited);
  assert(removed.length === found.length, `restore finds all: ${describe(edited, removed)}`);
  const restoreIds = findRemovedRetakeWordIds(edited);
  assert(
    restoreIds.length === cutIds.size && restoreIds.every((id) => cutIds.has(id)),
    "restore ids match the cut"
  );
  // Nothing was cut in the original: nothing to restore.
  assert(findRemovedRetakeWordIds(words).length === 0, "nothing to restore");

  // A region deleted wholesale (take and keeper both gone) is not a retake cut.
  const wiped = words.map((w) => (w.text.startsWith("never") || w.text === "We" || w.text === "upload." || w.text === "upload" || w.text === "anything." ? { ...w, deleted: true } : w));
  assert(
    !findRemovedRetakes(wiped).some((s) => s.kind === "retake" && texts(words, s.cutWordIds) === "We never upload."),
    "wholesale cut is not a removed retake"
  );

  // Memoized per words array.
  assert(getRetakeSuggestions(words) === getRetakeSuggestions(words), "memoized");
  assert(getRetakeSuggestions(edited) !== getRetakeSuggestions(words), "recomputed per array");
}

// --- Settings are tunable ---------------------------------------------------

{
  const words = script("I I think");
  assert(detectRetakes(words, { minConfidence: 0.95 }).length === 0, "minConfidence");
  const slow = script("I / / / / I think");
  assert(detectRetakes(slow).length === 0, "gap beyond maxRepeatGapS");
  assert(detectRetakes(slow, { maxRepeatGapS: 5 }).length === 1, "maxRepeatGapS override");
}

// --- Edge cases -------------------------------------------------------------

assert(detectRetakes([]).length === 0, "empty");
assert(detectRetakes(script("Hello")).length === 0, "single word");
expectNone("... ... um uh");
expectNone("Hello there. How are you? I'm fine, thanks.");

// Large transcripts stay fast.
{
  const sentence =
    "So the the idea is simple. We want to make editing feel like writing. | We want to make editing feel like writing a document.";
  const big = script(Array.from({ length: 400 }, () => sentence).join(" "));
  const t0 = performance.now();
  const found = detectRetakes(big);
  const ms = performance.now() - t0;
  assert(found.length >= 400, `big transcript found ${found.length}`);
  assert(ms < 2000, `big transcript took ${ms.toFixed(0)} ms`);
}

if (failures.length > 0) {
  throw new Error(`${failures.length} retake case(s) failed:\n- ${failures.join("\n- ")}`);
}
console.log("retakes-test: ok");
