/**
 * Project bundles end to end: manifest build / parse / validation (strict, with
 * malformed and hostile input), the version-migration hook, export → open →
 * import against an in-memory IndexedDB (with and without media, web and
 * desktop writers), relink checks, and cancellation.
 */

import { DEFAULT_CLEANUP_SETTINGS } from "../lib/audio/cleanupSettings";
import { MAX_VOLUME_REGIONS } from "../lib/audio/regions";
import type { Word } from "../lib/types";
import { CAPTION_PRESETS } from "../lib/captionStyle";
import { createFakeIndexedDb } from "./fakeIndexedDb";
import { BundleError, type BundleErrorCode } from "../lib/bundle/errors";
import { bundleErrorMessage, bundlePhaseLabel } from "../lib/bundle/messages";
import { translate, type MessageKey } from "../lib/i18n";
import {
  BUNDLE_FORMAT,
  BUNDLE_SCHEMA_VERSION,
  buildManifest,
  bundleMediaPath,
  migrateManifest,
  parseManifest,
  parseManifestWithNotices,
  type ManifestSource,
} from "../lib/bundle/manifest";
import { compareMediaIdentity, durationTolerance } from "../lib/bundle/mediaIdentity";
import { BlobZipSink, ZipWriter } from "../lib/bundle/zipWriter";
import type { RescriptDesktopBundle } from "../types/rescript-desktop";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function expectBundleError(
  run: () => unknown,
  code: BundleError["code"],
  label: string
): Promise<BundleError> {
  try {
    await run();
  } catch (err) {
    assert(err instanceof BundleError, `${label}: expected BundleError, got ${String(err)}`);
    assert(err.code === code, `${label}: expected "${code}", got "${err.code}" (${err.message})`);
    return err;
  }
  throw new Error(`${label}: expected BundleError "${code}"`);
}

const words = (): Word[] => [
  { id: 1, text: "hello", start: 0, end: 0.4, speaker: 0, deleted: false },
  { id: 2, text: "there", start: 0.5, end: 0.9, speaker: 1, deleted: true },
  { id: 3, text: "world", start: 1, end: 1.5, speaker: 1, deleted: false },
];

const source = (): ManifestSource => ({
  name: "Interview.mp4",
  mediaKind: "video",
  duration: 12.5,
  source: "base",
  transcriptLanguage: "en",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  showDeleted: true,
  words: words(),
  manualCuts: [{ id: 1, start: 2, end: 3 }],
  sceneBoundaries: [{ id: 1, time: 5 }],
  speakers: [
    { id: 0, name: "Ana" },
    { id: 1, name: "Bo" },
  ],
  thumbnail: "data:image/jpeg;base64,AAAA",
  media: { type: "video/mp4", size: 1234 },
});

/** Deeply mutable parsed JSON: the tests poke at arbitrary fields. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LooseJson = Record<string, any>;

const validManifest = () =>
  JSON.parse(
    JSON.stringify(buildManifest(source(), { includeMedia: true, sampleHash: null, appVersion: "9.9.9" }))
  ) as LooseJson;

async function manifestTests() {
  // Build → JSON → parse is lossless for every field.
  const built = buildManifest(
    { ...source(), ...({ sourcePath: "/Users/me/secret/Interview.mp4" } as object) },
    { includeMedia: true, sampleHash: `sha256:${"ab".repeat(32)}`, appVersion: "1.2.5", exportedAt: new Date(0) }
  );
  const json = JSON.stringify(built);
  assert(!json.includes("secret"), "device-local fields never leave the machine");
  const parsed = parseManifest(json);
  assert(parsed.format === BUNDLE_FORMAT && parsed.schemaVersion === BUNDLE_SCHEMA_VERSION, "header");
  assert(parsed.appVersion === "1.2.5" && parsed.exportedAt === "1970-01-01T00:00:00.000Z", "info");
  assert(JSON.stringify(parsed.project) === JSON.stringify(built.project), "project round-trips");
  assert(JSON.stringify(parsed.media) === JSON.stringify(built.media), "media round-trips");
  assert(parsed.media.path === "media/Interview.mp4", "media path");

  // Project-only bundles have no media path.
  const lean = parseManifest(
    JSON.stringify(buildManifest(source(), { includeMedia: false, appVersion: "1" }))
  );
  assert(!lean.media.included && lean.media.path === undefined, "project-only media");

  // Media path sanitising.
  for (const hostile of ["../../etc/passwd", "..", "a/../../b", "C:\\x\\y.mp4"]) {
    const path = bundleMediaPath(hostile);
    const segment = path.slice("media/".length);
    assert(path.startsWith("media/") && !/[/\\]/.test(segment), `one segment: ${hostile}`);
    assert(!segment.startsWith("."), `no leading dot: ${hostile}`);
  }
  assert(bundleMediaPath("a/b\\c.wav") === "media/a_b_c.wav", "separators flattened");
  // Long names are cut on code points: an emoji at the cut must not leave a
  // lone surrogate (which UTF-8 can't carry, so the entry wouldn't be found).
  for (let pad = 25; pad < 35; pad++) {
    const long = bundleMediaPath(`${"x".repeat(pad)}😀${"y".repeat(195)}.mp4`);
    const utf8 = new TextDecoder().decode(new TextEncoder().encode(long));
    assert(utf8 === long, `long name survives UTF-8 (pad ${pad})`);
    assert(long.endsWith(".mp4") && Array.from(long.slice(6)).length <= 200, "keeps the end");
  }
  assert(bundleMediaPath("...") === "media/media", "dots only");

  // Not JSON / not ours.
  await expectBundleError(() => parseManifest("{not json"), "invalid-manifest", "bad JSON");
  await expectBundleError(() => parseManifest("[]"), "not-a-bundle", "array");
  await expectBundleError(() => parseManifest('"x"'), "not-a-bundle", "string");
  await expectBundleError(
    () => parseManifest(JSON.stringify({ ...validManifest(), format: "other-app" })),
    "not-a-bundle",
    "foreign format"
  );

  // Versions.
  const newer = await expectBundleError(
    () => parseManifest(JSON.stringify({ ...validManifest(), schemaVersion: 99 })),
    "newer-version",
    "newer schema"
  );
  assert(newer.detail.version === 99, "newer-version reports the version");
  for (const bad of [0, -1, 1.5, "1", null]) {
    await expectBundleError(
      () => parseManifest(JSON.stringify({ ...validManifest(), schemaVersion: bad })),
      "invalid-manifest",
      `schemaVersion ${JSON.stringify(bad)}`
    );
  }

  // The migration hook: pretend the current version is 3 and v1 → v2 → v3 exist.
  {
    const v1 = { format: BUNDLE_FORMAT, schemaVersion: 1, old: true };
    const steps = {
      1: (m: Record<string, unknown>) => ({ ...m, schemaVersion: 2, step1: true }),
      2: (m: Record<string, unknown>) => ({ ...m, schemaVersion: 3, step2: true }),
    };
    const out = migrateManifest(v1, steps, 3);
    assert(out.schemaVersion === 3 && out.step1 && out.step2 && out.old, "migrations chain");
    await expectBundleError(
      () => migrateManifest(v1, { 2: steps[2] }, 3),
      "unsupported-version",
      "missing migration"
    );
    assert(migrateManifest({ schemaVersion: 1 }, {}, 1).schemaVersion === 1, "current version untouched");
  }

  // Field-level validation: each mutation must be rejected.
  const rejects: Array<[string, (m: LooseJson) => void]> = [
    ["missing project", (m) => delete m.project],
    ["missing media", (m) => delete m.media],
    ["empty name", (m) => (m.project.name = "   ")],
    ["name too long", (m) => (m.project.name = "x".repeat(2000))],
    ["bad media kind", (m) => (m.project.mediaKind = "image")],
    ["negative duration", (m) => (m.project.duration = -1)],
    ["absurd duration", (m) => (m.project.duration = 1e12)],
    ["showDeleted not bool", (m) => (m.project.showDeleted = "yes")],
    ["words not array", (m) => (m.project.words = {})],
    ["word not object", (m) => (m.project.words[0] = 5)],
    ["word id float", (m) => (m.project.words[0].id = 1.5)],
    ["word id string", (m) => (m.project.words[0].id = "1")],
    ["duplicate word id", (m) => (m.project.words[1].id = 1)],
    ["word ends before start", (m) => (m.project.words[0].end = -0.1)],
    ["word start > end", (m) => Object.assign(m.project.words[0], { start: 2, end: 1 })],
    ["word text not string", (m) => (m.project.words[0].text = 42)],
    ["word text huge", (m) => (m.project.words[0].text = "y".repeat(20_000))],
    ["speaker below -1", (m) => (m.project.words[0].speaker = -2)],
    ["deleted not bool", (m) => (m.project.words[0].deleted = 0)],
    ["cut reversed", (m) => (m.project.manualCuts[0] = { id: 1, start: 3, end: 2 })],
    ["duplicate cut id", (m) => m.project.manualCuts.push({ id: 1, start: 4, end: 5 })],
    ["boundary negative", (m) => (m.project.sceneBoundaries[0].time = -1)],
    ["speaker name not string", (m) => (m.project.speakers[0].name = null)],
    ["duplicate speaker", (m) => (m.project.speakers[1].id = 0)],
    // eslint-disable-next-line no-script-url -- a hostile thumbnail the validator must reject
    ["thumbnail script", (m) => (m.project.thumbnail = "javascript:alert(1)")],
    ["thumbnail svg", (m) => (m.project.thumbnail = "data:image/svg+xml;base64,AAAA")],
    ["media size float", (m) => (m.media.size = 1.5)],
    ["media size negative", (m) => (m.media.size = -1)],
    ["media type junk", (m) => (m.media.type = "video/mp4; <script>")],
    ["media included no path", (m) => delete m.media.path],
    ["media path traversal", (m) => (m.media.path = "media/../manifest.json")],
    ["media path outside", (m) => (m.media.path = "../evil.mp4")],
    ["media path nested", (m) => (m.media.path = "media/a/b.mp4")],
    ["media path absolute", (m) => (m.media.path = "/etc/passwd")],
    ["media path backslash", (m) => (m.media.path = "media\\..\\x")],
    ["path without media", (m) => Object.assign(m.media, { included: false })],
    ["sample hash malformed", (m) => (m.media.sampleHash = "md5:abc")],
    ["appVersion huge", (m) => (m.appVersion = "v".repeat(1000))],
  ];
  for (const [label, mutate] of rejects) {
    const m = validManifest();
    mutate(m);
    await expectBundleError(() => parseManifest(JSON.stringify(m)), "invalid-manifest", label);
  }
  // NaN / Infinity can't be in JSON, but a hand-written 1e400 parses as Infinity.
  {
    const text = JSON.stringify(validManifest()).replace('"duration":12.5', '"duration":1e400');
    await expectBundleError(() => parseManifest(text), "invalid-manifest", "Infinity duration");
  }

  // Too many words: rejected before any per-word work.
  {
    const m = validManifest();
    m.project.words = { length: 2_000_000 };
    await expectBundleError(() => parseManifest(JSON.stringify(m)), "invalid-manifest", "object as words");
  }

  // Lenient where a newer app may simply know more values; strict output either way.
  {
    const m = validManifest();
    m.project.source = "some-future-model";
    m.project.transcriptLanguage = "tlh";
    m.unknownTopLevel = { anything: true };
    m.project.extra = "dropped";
    m.project.words[0].extra = "dropped";
    m.project.name = "Line\u0000break\nname.mp4";
    const { manifest: parsed, notices } = parseManifestWithNotices(JSON.stringify(m));
    assert(parsed.project.source === "base", "unknown source falls back");
    assert(
      notices.length === 2 &&
        notices.some((n) => n.setting === "source" && n.value === "some-future-model") &&
        notices.some((n) => n.setting === "transcriptLanguage"),
      "resets are reported"
    );
    assert(parseManifestWithNotices(JSON.stringify(validManifest())).notices.length === 0, "no notices normally");
    assert(parsed.project.transcriptLanguage !== ("tlh" as never), "unknown language falls back");
    assert(!("unknownTopLevel" in parsed) && !("extra" in parsed.project), "unknown fields dropped");
    assert(!("extra" in parsed.project.words[0]), "unknown word fields dropped");
    assert(parsed.project.name === "Line break name.mp4", "control characters cleaned");
  }
  // Optional arrays default to empty; prototype keys can't pollute.
  {
    const m = validManifest();
    delete m.project.manualCuts;
    delete m.project.sceneBoundaries;
    delete m.project.speakers;
    delete m.project.thumbnail;
    const text = JSON.stringify(m).replace('"project":{', '"project":{"__proto__":{"polluted":true},');
    const parsed = parseManifest(text);
    assert(parsed.project.manualCuts.length === 0 && parsed.project.speakers.length === 0, "defaults");
    assert(({} as Record<string, unknown>).polluted === undefined, "no prototype pollution");
    assert(!("captions" in parsed.project), "no captions in, none out");
  }
  // Caption settings travel with the project, read leniently.
  {
    const captions = {
      enabled: true,
      preset: "karaoke" as const,
      style: { ...CAPTION_PRESETS.karaoke, size: 11 },
    };
    const built = buildManifest({ ...source(), captions }, {
      includeMedia: false,
      sampleHash: null,
      appVersion: "9.9.9",
    });
    const parsed = parseManifest(JSON.stringify(built));
    assert(JSON.stringify(parsed.project.captions) === JSON.stringify(captions), "captions round-trip");
    const m = JSON.parse(JSON.stringify(built)) as LooseJson;
    m.project.captions.style.size = 999;
    m.project.captions.style.font = "unknown-font";
    const lenient = parseManifest(JSON.stringify(m)).project.captions;
    assert(lenient?.enabled === true && lenient.preset === "karaoke", "valid fields kept");
    assert(lenient?.style.size === CAPTION_PRESETS.karaoke.size, "an invalid field falls back, not the file");
  }
  // Audio settings and selection volume travel too, read leniently.
  {
    const audio = {
      leveling: { enabled: true, amount: 0.6 },
      loudnessTarget: "podcast" as const,
      cleanup: { ...DEFAULT_CLEANUP_SETTINGS, denoise: { enabled: true, amount: 0.4 } },
    };
    const volumeRegions = [{ id: 3, start: 1, end: 2, gainDb: -6, muted: false }];
    const built = buildManifest({ ...source(), audio, volumeRegions }, {
      includeMedia: false,
      sampleHash: null,
      appVersion: "9.9.9",
    });
    const parsed = parseManifest(JSON.stringify(built));
    assert(JSON.stringify(parsed.project.audio) === JSON.stringify(audio), "audio settings round-trip");
    assert(JSON.stringify(parsed.project.volumeRegions) === JSON.stringify(volumeRegions), "volume regions round-trip");
    const m = JSON.parse(JSON.stringify(built)) as LooseJson;
    m.project.audio.loudnessTarget = "cinema";
    m.project.volumeRegions.push({ start: "x" });
    const lenient = parseManifest(JSON.stringify(m)).project;
    assert(lenient.audio?.loudnessTarget === "off" && lenient.audio.leveling.amount === 0.6, "unknown target falls back");
    assert(lenient.volumeRegions?.length === 1, "a malformed region is dropped, not the file");
    const none = parseManifest(JSON.stringify(buildManifest(source(), { includeMedia: false, sampleHash: null, appVersion: "9.9.9" })));
    assert(!("audio" in none.project) && !("volumeRegions" in none.project), "no audio in, none out");
  }
  // Pauses, copies and markers: copies kept inside the media (12.5 s here),
  // markers only inside the pauses and copies the project has. On the way in
  // and on the way out.
  {
    const insertions = [
      { id: 1, at: 2, duration: 1, fill: { kind: "pause" } },
      { id: 2, at: 3, duration: 1000, fill: { kind: "range", start: 5000, end: 6000, rate: 1 } },
      { id: 3, at: 4, duration: 5, fill: { kind: "range", start: 10, end: 15, rate: 1 } },
    ];
    const markers = [
      { id: 1, name: "In the pause", at: 2, insertion: 1, offset: 0.5 },
      { id: 2, name: "In the copy past the end", at: 3, insertion: 2, offset: 1 },
      { id: 3, name: "In one since deleted", at: 5, insertion: 9, offset: 1 },
    ];
    const m = validManifest();
    m.project.insertions = insertions;
    m.project.markers = markers;
    const built = buildManifest({ ...source(), insertions, markers } as ManifestSource, {
      includeMedia: false,
      sampleHash: null,
      appVersion: "9.9.9",
    });
    for (const [project, label] of [[parseManifest(JSON.stringify(m)).project, "read"], [built.project, "written"]] as const) {
      const kept = (project.insertions ?? []).map((i) => (i.fill.kind === "range" ? [i.id, i.fill.start, i.fill.end] : [i.id]));
      assert(JSON.stringify(kept) === JSON.stringify([[1], [3, 10, 12.5]]), `${label}: copies inside the media (${JSON.stringify(kept)})`);
      const anchors = (project.markers ?? []).map((x) => [x.id, x.insertion ?? null]);
      assert(JSON.stringify(anchors) === JSON.stringify([[1, 1], [2, null], [3, null]]), `${label}: markers only in what's there (${JSON.stringify(anchors)})`);
    }
  }
}

function identityTests() {
  const expected = { name: "a.mp4", size: 100, duration: 10, sampleHash: "sha256:x" };
  const base = { name: "a.mp4", size: 100, duration: 10.2, sampleHash: "sha256:x" };
  assert(compareMediaIdentity(expected, base).verdict === "match", "match");
  assert(compareMediaIdentity(expected, { ...base, name: "b.mp4" }).verdict === "renamed", "renamed");
  assert(compareMediaIdentity(expected, { ...base, size: 101 }).verdict === "mismatch", "size");
  // Duration decides when there's no content hash to go on…
  const noHash = { ...base, sampleHash: null };
  assert(compareMediaIdentity(expected, { ...noHash, duration: 11 }).verdict === "mismatch", "duration");
  // …but a matching hash outvotes a (possibly estimated) duration.
  const estimated = compareMediaIdentity(expected, { ...base, duration: 11 });
  assert(estimated.verdict === "match" && estimated.duration === false, "hash outvotes duration");
  // Tolerance scales with length: 0.5 s floor, 0.5% above 100 s.
  assert(durationTolerance(10) === 0.5 && durationTolerance(3600) === 18, "tolerance");
  const long = { ...expected, duration: 3600, sampleHash: undefined };
  assert(compareMediaIdentity(long, { ...noHash, duration: 3615 }).verdict === "match", "long file within 0.5%");
  assert(compareMediaIdentity(long, { ...noHash, duration: 3630 }).verdict === "mismatch", "long file beyond 0.5%");
  assert(
    compareMediaIdentity(expected, { ...base, sampleHash: "sha256:y" }).verdict === "mismatch",
    "content"
  );
  const unknown = compareMediaIdentity(expected, { ...base, duration: null, sampleHash: null });
  assert(unknown.verdict === "match" && unknown.duration === null && unknown.content === null, "unknowns");
}

function messageTests() {
  const t = (key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params);
  const codes = [
    "not-a-bundle", "corrupt", "unsupported-zip", "invalid-manifest", "newer-version",
    "unsupported-version", "too-large", "media-missing", "media-required", "media-unsupported",
    "project-missing", "storage-full", "no-space", "cancelled", "failed",
  ] as const satisfies readonly BundleErrorCode[];
  const seen = new Set<string>();
  for (const code of codes) {
    const message = bundleErrorMessage(new BundleError(code, "x"), t);
    assert(message && !message.startsWith("bundle.error"), `message for ${code}`);
    seen.add(message);
  }
  assert(seen.size === codes.length, "each error code has its own message");
  assert(bundleErrorMessage(new Error("boom"), t) === t("bundle.error.failed"), "unknown errors are generic");
  assert(bundlePhaseLabel("preparing", t) === t("bundle.phasePreparing"), "preparing");
  assert(bundlePhaseLabel("preparing", t, { saveDialog: true }) === t("bundle.phaseChoosing"), "choosing");
  assert(bundlePhaseLabel("verifying", t) === t("bundle.phaseVerifying"), "verifying");
}

async function roundTripTests() {
  const g = globalThis as unknown as Record<string, unknown>;
  const idb = createFakeIndexedDb();
  g.indexedDB = idb.factory;
  g.window = {};
  console.warn = () => {};

  const { putProject, getProject, listProjects } = await import("../lib/projects");
  const bundles = await import("../lib/projectBundle");
  const {
    createDownloadTarget,
    createDesktopTarget,
    exportProjectBundle,
    openProjectBundle,
    importProjectBundle,
    checkRelinkMedia,
    bundleSizes,
    isProjectBundleFile,
    bundleFileName,
  } = bundles;

  const mediaBytes = new Uint8Array(3 * 1024 * 1024 + 17);
  for (let i = 0; i < mediaBytes.length; i++) mediaBytes[i] = (i * 7919) & 0xff;
  const media = new Blob([mediaBytes], { type: "video/mp4" });
  const originalId = await putProject({
    ...source(),
    media,
    mediaType: "video/mp4",
    sourcePath: "/home/me/private/Interview.mp4",
    sourceSize: media.size,
    sourceMtime: 1,
  });

  assert(bundleFileName("Interview.mp4") === "Interview.rescript", "file name");
  assert(bundleFileName(".mp4") === "Project.rescript", "file name fallback");
  assert(isProjectBundleFile({ name: "X.RESCRIPT" }) && !isProjectBundleFile({ name: "x.mp4" }), "detect");

  const exportTo = async (includeMedia: boolean) => {
    let out: Blob | null = null;
    let name = "";
    const phases: string[] = [];
    const result = await exportProjectBundle(originalId, {
      includeMedia,
      target: createDownloadTarget((blob, fileName) => {
        out = blob;
        name = fileName;
      }),
      onProgress: (p) => phases.push(p.phase),
    });
    assert(result.status === "saved" && out, "exported");
    assert(name === "Interview.rescript" && result.fileName === name, "export name");
    assert(result.size === (out as Blob).size, "export size");
    return { blob: out as unknown as Blob, phases };
  };

  // --- With media ---
  const full = await exportTo(true);
  assert(full.phases.includes("writing") && full.phases.at(-1) === "finishing", "export phases");
  const record = (await getProject(originalId))!;
  const sizes = bundleSizes(record);
  assert(Math.abs(sizes.withMedia - full.blob.size) < 64, `size estimate ${sizes.withMedia} vs ${full.blob.size}`);
  const rawText = new TextDecoder().decode(new Uint8Array(await full.blob.arrayBuffer()).slice(0, 4000));
  assert(!rawText.includes("private"), "source path not exported");

  const opened = await openProjectBundle(full.blob);
  assert(opened.media && opened.media.size === media.size, "bundled media found");
  assert(opened.media.name === "Interview.mp4" && opened.media.type === "video/mp4", "media name/type");
  assert(opened.manifest.media.sampleHash?.startsWith("sha256:"), "sample hash written");
  assert(Array.isArray(opened.notices) && opened.notices.length === 0, "no notices for a current bundle");

  const phases: string[] = [];
  const imported = await importProjectBundle(opened, { onProgress: (p) => phases.push(p.phase) });
  assert(phases.includes("verifying") && phases.at(-1) === "saving", "import phases");
  assert(imported.projectId !== originalId, "import creates a new project");
  const copy = (await getProject(imported.projectId))!;
  for (const key of ["name", "mediaKind", "duration", "source", "transcriptLanguage", "showDeleted", "createdAt"] as const) {
    assert(copy[key] === record[key], `imported ${key}`);
  }
  for (const key of ["words", "manualCuts", "sceneBoundaries", "speakers"] as const) {
    assert(JSON.stringify(copy[key]) === JSON.stringify(record[key]), `imported ${key}`);
  }
  assert(copy.thumbnail === record.thumbnail, "thumbnail carried");
  assert(copy.sourcePath === undefined, "no source path on a bundled import");
  const copied = new Uint8Array(await copy.media.arrayBuffer());
  assert(copied.length === mediaBytes.length && copied.every((b, i) => b === mediaBytes[i]), "media bytes");
  // Importing again makes yet another project.
  const again = await importProjectBundle(await openProjectBundle(full.blob));
  assert(again.projectId !== imported.projectId, "every import is new");
  assert((await listProjects()).length === 3, "nothing overwritten");

  // A damaged media byte is caught by the checksum, and nothing is saved.
  {
    const bytes = new Uint8Array(await full.blob.arrayBuffer());
    bytes[bytes.length - 1024 * 1024] ^= 0xff; // inside the media, before the directory
    const damaged = await openProjectBundle(new Blob([bytes]));
    await expectBundleError(() => importProjectBundle(damaged), "corrupt", "damaged media");
    assert((await listProjects()).length === 3, "damaged import saved nothing");
  }
  // Truncated download.
  await expectBundleError(
    async () => openProjectBundle(full.blob.slice(0, full.blob.size - 100)),
    "not-a-bundle",
    "truncated bundle"
  );
  await expectBundleError(
    async () => openProjectBundle(new Blob(["hello"])),
    "not-a-bundle",
    "not a zip"
  );
  // A ZIP without a manifest, and one whose manifest names missing media.
  {
    const sink = new BlobZipSink();
    const w = new ZipWriter(sink);
    await w.addBytes("readme.txt", "hi");
    await w.finish();
    await expectBundleError(async () => openProjectBundle(sink.toBlob()), "not-a-bundle", "no manifest");

    const sink2 = new BlobZipSink();
    const w2 = new ZipWriter(sink2);
    await w2.addBytes("manifest.json", JSON.stringify(validManifest()));
    await w2.finish();
    await expectBundleError(async () => openProjectBundle(sink2.toBlob()), "media-missing", "missing media");

    const sink3 = new BlobZipSink();
    const w3 = new ZipWriter(sink3);
    await w3.addBytes("manifest.json", JSON.stringify({ ...validManifest(), schemaVersion: 7 }));
    await w3.finish();
    await expectBundleError(async () => openProjectBundle(sink3.toBlob()), "newer-version", "newer bundle");
  }

  // --- Project only ---
  const lean = await exportTo(false);
  assert(!lean.phases.includes("writing"), "no media phase");
  assert(lean.blob.size < 10_000, "project-only bundle is small");
  assert(Math.abs(bundleSizes(record).projectOnly - lean.blob.size) < 64, "project-only size estimate");
  const leanOpened = await openProjectBundle(lean.blob);
  assert(leanOpened.media === null && !leanOpened.manifest.media.included, "no media inside");
  await expectBundleError(() => importProjectBundle(leanOpened), "media-required", "relink required");
  await expectBundleError(
    () => importProjectBundle(leanOpened, { media: new File(["x"], "notes.txt", { type: "text/plain" }) }),
    "media-unsupported",
    "relink with a non-media file"
  );

  const probe = (seconds: number | null) => async () => seconds;
  const same = new File([mediaBytes], "Interview.mp4", { type: "video/mp4" });
  assert((await checkRelinkMedia(leanOpened, same, probe(12.5))).verdict === "match", "relink match");
  const renamed = new File([mediaBytes], "interview-final.mp4", { type: "video/mp4" });
  assert((await checkRelinkMedia(leanOpened, renamed, probe(12.5))).verdict === "renamed", "relink renamed");
  const other = mediaBytes.slice();
  other[0] ^= 1;
  const sameSizeOther = new File([other], "Interview.mp4", { type: "video/mp4" });
  const otherCheck = await checkRelinkMedia(leanOpened, sameSizeOther, probe(12.5));
  assert(otherCheck.verdict === "mismatch" && otherCheck.content === false, "relink content mismatch");
  // The right bytes with a misreported length: the content hash wins.
  const misread = await checkRelinkMedia(leanOpened, same, probe(30));
  assert(misread.verdict === "match" && misread.duration === false, "hash outvotes a misread duration");
  const smaller = await checkRelinkMedia(leanOpened, new File(["abc"], "Interview.mp4"), probe(null));
  assert(smaller.verdict === "mismatch" && !smaller.size, "relink size mismatch");

  // Audio relinked into a video project ("Import anyway"): the file decides the kind.
  const audioOnly = new File([mediaBytes], "Interview.m4a", { type: "audio/mp4" });
  const asAudio = await importProjectBundle(leanOpened, { media: audioOnly });
  assert((await getProject(asAudio.projectId))!.mediaKind === "audio", "relinked kind follows the file");

  const relinked = await importProjectBundle(leanOpened, { media: renamed });
  const relinkedRecord = (await getProject(relinked.projectId))!;
  assert(relinkedRecord.name === "Interview.mp4", "relinked project keeps its name");
  assert(relinkedRecord.mediaKind === "video", "relinked video stays video");
  assert(relinkedRecord.media.size === mediaBytes.length, "relinked media stored");
  assert(JSON.stringify(relinkedRecord.words) === JSON.stringify(record.words), "relinked words");

  // A hand-made bundle with 100,000 volume regions (uncapped, the import
  // froze the tab for 93 s) opens at once and imports the first ones.
  {
    const m = JSON.parse(JSON.stringify(leanOpened.manifest)) as LooseJson;
    m.project.volumeRegions = Array.from({ length: 100_000 }, (_, i) => ({ id: i + 1, start: i / 10, end: i / 10 + 0.05, gainDb: -6, muted: false }));
    const sink = new BlobZipSink();
    const w = new ZipWriter(sink);
    await w.addBytes("manifest.json", JSON.stringify(m));
    await w.finish();
    const t0 = performance.now();
    const heavy = await openProjectBundle(sink.toBlob());
    const ms = performance.now() - t0;
    assert(heavy.manifest.project.volumeRegions?.length === MAX_VOLUME_REGIONS && ms < 2000, `opened capped, in ${ms.toFixed(0)} ms`);
    const saved = (await getProject((await importProjectBundle(heavy, { media: renamed })).projectId))!;
    assert(saved.volumeRegions?.length === MAX_VOLUME_REGIONS, "and imported capped");
  }

  // --- Storage full ---
  {
    const nav = { storage: { estimate: async () => ({ usage: 10, quota: 100 }) } };
    Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });
    await expectBundleError(
      () => importProjectBundle(leanOpened, { media: renamed }),
      "storage-full",
      "storage pre-check"
    );
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    idb.failNextPut(Object.assign(new Error("full"), { name: "QuotaExceededError" }));
    await expectBundleError(
      () => importProjectBundle(leanOpened, { media: renamed }),
      "storage-full",
      "quota during save"
    );
  }

  // --- Cancel ---
  {
    const controller = new AbortController();
    const result = await exportProjectBundle(originalId, {
      includeMedia: true,
      signal: controller.signal,
      target: createDownloadTarget(() => {
        throw new Error("must not deliver a cancelled export");
      }),
      onProgress: (p) => {
        if (p.phase === "writing") controller.abort();
      },
    });
    assert(result.status === "cancelled", "aborted export is cancelled");
    const cancelledImport = new AbortController();
    cancelledImport.abort();
    await expectBundleError(
      () => importProjectBundle(opened, { signal: cancelledImport.signal }),
      "cancelled",
      "aborted import"
    );
  }
  await expectBundleError(
    () => exportProjectBundle("no-such-project", { includeMedia: false }),
    "project-missing",
    "export missing project"
  );

  // --- Desktop writer (a fake main process) ---
  {
    let file = new Uint8Array(0);
    let committed = false;
    let discarded = false;
    const calls: string[] = [];
    const append = (b: Uint8Array) => {
      const next = new Uint8Array(file.length + b.length);
      next.set(file);
      next.set(b, file.length);
      file = next;
    };
    const fake: RescriptDesktopBundle = {
      begin: async (name) => {
        calls.push(`begin:${name}`);
        return { ok: true, writeId: "w1", name: "Chosen.rescript" };
      },
      write: async (_id, bytes) => {
        append(bytes);
        return { ok: true };
      },
      patch: async (_id, offset, bytes) => {
        assert(offset + bytes.length <= file.length, "patch inside the file");
        file.set(bytes, offset);
        return { ok: true };
      },
      writeFile: async (_id, f, onProgress) => {
        calls.push("writeFile");
        const bytes = new Uint8Array(await f.arrayBuffer());
        append(bytes);
        onProgress?.(bytes.length);
        const { crc32 } = await import("../lib/bundle/crc32");
        return { ok: true, crc: crc32(bytes), size: bytes.length };
      },
      writeMedia: async () => {
        throw new Error("no media engine in this test");
      },
      end: async (_id, commit) => {
        if (commit) committed = true;
        else discarded = true;
        return commit
          ? { ok: true, savedId: "s1", name: "Chosen.rescript", size: file.length }
          : { ok: false, code: "cancelled" };
      },
      reveal: async () => ({ ok: true }),
    };
    const result = await exportProjectBundle(originalId, {
      includeMedia: true,
      target: createDesktopTarget(fake, "Export"),
    });
    assert(result.status === "saved" && result.savedId === "s1", "desktop export saved");
    assert(result.fileName === "Chosen.rescript", "desktop uses the chosen name");
    assert(committed && !discarded, "desktop commit");
    assert(calls[0] === "begin:Interview.rescript" && calls.includes("writeFile"), "desktop calls");
    const reopened = await openProjectBundle(new Blob([file]));
    await reopened.verifyMedia({});
    assert(reopened.media?.size === mediaBytes.length, "desktop bundle reads back");

    // Save dialog dismissed: cancelled, nothing written.
    const cancelled = await exportProjectBundle(originalId, {
      includeMedia: true,
      target: createDesktopTarget(
        { ...fake, begin: async () => ({ ok: false, code: "cancelled" }) },
        "Export"
      ),
    });
    assert(cancelled.status === "cancelled", "dismissed dialog");

    // Disk full mid-write: discarded, reported.
    discarded = false;
    const full = createDesktopTarget(
      { ...fake, writeFile: async () => ({ ok: false, code: "no-space" }) },
      "Export"
    );
    await expectBundleError(
      () => exportProjectBundle(originalId, { includeMedia: true, target: full }),
      "no-space",
      "disk full"
    );
    assert(discarded, "partial bundle discarded");
  }
}

async function main() {
  await manifestTests();
  identityTests();
  messageTests();
  await roundTripTests();
  console.log("ALL PROJECT BUNDLE TESTS PASSED");
}

// The project modules open a BroadcastChannel, which would keep Bun running.
main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
