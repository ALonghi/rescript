"use client";

import type { FFmpeg } from "@ffmpeg/ffmpeg";
import { en } from "@/lib/i18n/messages/en";
import { hasWasmSimd } from "@/lib/wasmFeatures";
import type { HeldRange } from "./exportArgs";
import type { CaptionBurnIn } from "./captionAss";
import type { Chapter } from "./chapters";
import { removeFiles, writeCaptionFiles, writeChapters } from "./ffmpegFiles";
import {
  AUDIO_STREAM_RE,
  buildAudioExport,
  buildVideoExport,
  extractAudioArgs,
  parseVideoFrameRate,
  type AudioExportOptions,
  type EncoderTuning,
  type ExportPlan,
  type FrameRate,
  type VideoExportOptions,
} from "./exportArgs";
import { progressRatio, progressSeconds, wasmRenderProgress } from "./ffmpegProgress";
import { setChannelStats, setPictureEnd, setVideoFrameRate } from "./media";
import { measurePictureEnd } from "./pictureEnd";
import { createChannelScanParser } from "./audio/channelScan";
import { UNPROCESSED_AUDIO, type AudioRequest } from "./audio/exportGraph";
import { prepareAudioGraph, renderProgress, type PreparedAudio } from "./audio/exportJob";
import { encodeFloatWav } from "./audio/wav";

export type {
  AudioExportFormat,
  AudioExportOptions,
  VideoExportFormat,
  VideoExportOptions,
  VideoExportResolution,
} from "./exportArgs";

/**
 * Which ffmpeg.wasm core binary to load.
 *
 * - `"mt"` — `@ffmpeg/core-mt`: multi-threaded, fixed 1 GiB shared heap.
 *   Faster, but the heap is committed up front and cannot grow, so 1080p /
 *   original exports reliably OOM (or fail to instantiate under Electron
 *   memory pressure after ASR). Companion to the hang-watchdog in PR #92.
 * - `"st"` — `@ffmpeg/core`: single-threaded, growable 32 MiB → 2 GiB.
 *   Slower encode, but the headroom that high-res export needs.
 */
export type FFmpegCoreKind = "mt" | "st";

const CORE_BASE: Record<FFmpegCoreKind, string> = {
  mt: "/vendor/ffmpeg",
  st: "/vendor/ffmpeg-st",
};

const INPUT_NAME = "input_video";
const MOUNT_DIR = "/mnt_input";

/**
 * Above this, the input is mounted instead of copied into MEMFS.
 *
 * Copying stays the default because it is measurably faster: MEMFS reads are
 * plain memory reads, while a mounted file pays a `Blob.slice` +
 * `FileReaderSync` round trip per avio block (~1.7x slower end to end on a
 * 300 MB file). But it also holds the whole file in memory several times over
 * — the `fetchFile` ArrayBuffer, the structured clone to the worker, and
 * MEMFS's own copy, which is a JS-heap `Uint8Array` rather than wasm memory —
 * and it cannot work at all at 2 GiB (see `mountInput`). A quarter-gig cap
 * keeps the fast path for the sizes it comfortably handles and mounts the rest.
 */
const COPY_INPUT_MAX_BYTES = 256 * 1024 * 1024;

/**
 * How long `exec` may go without any log or progress event before we treat the
 * core as wedged (see {@link execWithWatchdog}).
 *
 * This is a liveness budget, not a time limit: a genuinely slow 4K export runs
 * for hours and resets the timer several times a second the whole way. It only
 * has to clear the longest legitimate silence, which is the final mux —
 * `-movflags +faststart` rewrites the entire output file after the last frame
 * is encoded, and nothing is logged while it does.
 */
const EXEC_STALL_TIMEOUT_MS = 120_000;

/** How long `ffmpeg.load` may take before we treat the core as wedged. */
const LOAD_TIMEOUT_MS = 60_000;

let ffmpegPromise: Promise<FFmpeg> | null = null;
/** Which core `ffmpegPromise` resolved (or is resolving) to. */
let loadedKind: FFmpegCoreKind | null = null;
let writtenFor: File | null = null;
/** Path `writtenFor`'s media is readable at, and whether it came from a mount. */
let inputPath = INPUT_NAME;
let inputMounted = false;

/** Public asset directory for a core kind — exported for tests / copy-assets. */
export function coreAssetBase(kind: FFmpegCoreKind): string {
  return CORE_BASE[kind];
}

/**
 * Core used for video/audio export. Always the growable single-threaded build:
 * the multi-threaded 1 GiB ceiling is what made 1080p/original fail in the
 * desktop app (and hang before the PR #92 watchdog).
 */
export function exportCoreKind(): FFmpegCoreKind {
  return "st";
}

/**
 * Encoders export runs in this core. WebM uses VP8 because libvpx-vp9
 * crashes it, and libopus at complexity 4 because 5 and above crash it on
 * stereo audio.
 */
export const WASM_ENCODER_TUNING: EncoderTuning = { webmEncoder: "libvpx", opusComplexity: 4 };

async function loadFFmpegInstance(kind: FFmpegCoreKind): Promise<FFmpeg> {
  const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
    import("@ffmpeg/ffmpeg"),
    import("@ffmpeg/util"),
  ]);
  // Multi-threaded ffmpeg.wasm needs SharedArrayBuffer, i.e. a
  // cross-origin-isolated page (COOP/COEP from vercel.json on the web, from
  // the app:// handler in Electron). Without it the core throws a bare
  // "SharedArrayBuffer is not defined" from deep inside the worker. The
  // single-threaded core does not need SAB for pthreads, but the rest of the
  // editor (ORT) still does, and UploadScreen already gates on isolation.
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === "undefined") {
    throw new Error(en["error.mediaEngineNotReady"]);
  }
  // Both cores are SIMD builds, so on an engine without it they fail to
  // compile — as an emscripten abort() wrapping "CompileError: ... Wasm SIMD
  // unsupported", which reaches the caller as an opaque string and ends up
  // shown as the generic "Failed to process this file." Check first so the
  // message names the actual problem. UploadScreen gates on the same check,
  // so this only fires if support changed underneath us.
  if (!hasWasmSimd()) {
    throw new Error(en["error.simdUnsupported"]);
  }
  const base = CORE_BASE[kind];
  const ffmpeg = new FFmpeg();
  try {
    const coreURL = await toBlobURL(`${base}/ffmpeg-core.js`, "text/javascript");
    const wasmURL = await toBlobURL(
      `${base}/ffmpeg-core.wasm`,
      "application/wasm"
    );
    // Only the multi-threaded build ships a pthread worker.
    const workerURL =
      kind === "mt"
        ? await toBlobURL(`${base}/ffmpeg-core.worker.js`, "text/javascript")
        : undefined;
    // A corrupt / stale cached wasm (common right after an in-app update
    // before the session cache is cleared) makes `load` hang forever, which
    // looked like the app freezing on "add media". Bound it so the user gets
    // an error they can recover from instead of an endless spinner.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(en["error.mediaEngineStalled"]));
      }, LOAD_TIMEOUT_MS);
      ffmpeg
        .load({
          coreURL,
          wasmURL,
          ...(workerURL ? { workerURL } : {}),
          // Served same-origin (copied on postinstall): the bundled class worker
          // contains a dynamic import() that Next's bundler cannot handle.
          classWorkerURL: new URL(
            "/vendor/ffmpeg-class/worker.js",
            location.href
          ).href,
        })
        .then(() => {
          clearTimeout(timer);
          resolve();
        })
        .catch((err: unknown) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  } catch (err) {
    // Drop a half-started class worker before the MT→ST fallback retries,
    // otherwise the failed attempt keeps whatever it allocated.
    try {
      ffmpeg.terminate();
    } catch {
      // Already gone.
    }
    throw err;
  }
  return ffmpeg;
}

/**
 * Lazily load a singleton ffmpeg.wasm instance.
 *
 * `kind` selects the core binary. If a different kind is already loaded it is
 * terminated first. Requesting `"mt"` falls back to `"st"` when the fixed 1 GiB
 * shared heap cannot be allocated — the failure mode Discord reported as
 * "ffmpeg not starting" in the desktop app after transcription.
 */
export async function getFFmpeg(kind: FFmpegCoreKind = "mt"): Promise<FFmpeg> {
  // A growable ST instance already satisfies any MT request, and swapping back
  // to MT would re-introduce the 1 GiB allocation that may have just failed.
  if (ffmpegPromise && (loadedKind === kind || loadedKind === "st")) {
    return ffmpegPromise;
  }
  if (ffmpegPromise) {
    await releaseFFmpeg();
  }

  const requested = kind;
  loadedKind = requested;
  ffmpegPromise = (async () => {
    try {
      return await loadFFmpegInstance(requested);
    } catch (err) {
      if (requested !== "mt") throw err;
      // MT instantiate failed (typically can't reserve the 1 GiB SharedArrayBuffer).
      // Hand the half-built worker back and retry with the growable core.
      console.warn(
        "Multi-threaded ffmpeg core failed to load; retrying single-threaded.",
        err
      );
      loadedKind = "st";
      return await loadFFmpegInstance("st");
    }
  })();
  ffmpegPromise.catch(() => {
    ffmpegPromise = null;
    loadedKind = null;
  });
  return ffmpegPromise;
}

/**
 * Terminate the ffmpeg worker and hand its heap back to the browser.
 *
 * The multi-threaded core is built with INITIAL_MEMORY === MAXIMUM_MEMORY ===
 * 1 GiB on a shared WebAssembly.Memory, so the full gigabyte is committed the
 * moment the core instantiates and never shrinks — deleting MEMFS files frees
 * nothing. Held across transcription it sits alongside onnxruntime's heap, the
 * model weights and the decoded PCM, and WebKit kills the tab for it ("This
 * webpage was reloaded because it was using significant memory"). Nothing needs
 * ffmpeg between audio extraction and export, so drop it there and pay one
 * re-init (export then loads the growable single-threaded core).
 */
export async function releaseFFmpeg(): Promise<void> {
  const pending = ffmpegPromise;
  if (!pending) return;
  // Clear first so a concurrent getFFmpeg() builds a fresh instance rather than
  // handing out the one we are about to terminate.
  ffmpegPromise = null;
  loadedKind = null;
  writtenFor = null;
  // The worker owns the filesystem, so its mounts and MEMFS files die with it.
  inputMounted = false;
  inputPath = INPUT_NAME;
  try {
    (await pending).terminate();
  } catch {
    // Load failed or the worker is already gone — the heap went with it.
  }
}

/**
 * Run `ffmpeg.exec` under a liveness watchdog, so a wedged core fails instead
 * of hanging.
 *
 * The multi-threaded core runs the filtergraph and the encoder on real
 * pthreads. When one of those traps — reliably, when the fixed 1 GiB heap runs
 * out — that thread dies and the main ffmpeg thread blocks on a futex it will
 * never be woken from. Nothing reports this: the trap happens in a nested
 * worker, so it never reaches the class worker's `onerror` (patched in, see
 * `patches/README.md`), and the message protocol has no reply for "the core
 * stopped existing". The `exec` promise simply never settles, which is what put
 * export at "Rendering in your browser… 0%" forever.
 *
 * Silence is the signal. The core logs continuously while it is working — the
 * encoder's status line alone lands several times a second — and `postMessage`
 * from the worker still reaches us while its message thread is blocked inside
 * `exec`. So a long enough gap with no log *and* no progress means the work has
 * stopped, whatever killed it.
 *
 * Terminating is the only recovery: it kills the pthreads along with the
 * worker, hands the gigabyte back, and makes the pending `exec` reject so the
 * caller unblocks. The next export builds a fresh core.
 *
 * Exported, and `stallTimeoutMs` overridable, only so `tests/ffmpeg-watchdog-test.ts`
 * can drive it against a stub — there is no way to wedge a real core on demand.
 */
export async function execWithWatchdog(
  ffmpeg: FFmpeg,
  args: string[],
  stallTimeoutMs: number = EXEC_STALL_TIMEOUT_MS
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;
  const beat = () => {
    if (stalled) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      // Drop the singleton first (that part of releaseFFmpeg is synchronous) so
      // the next export builds a fresh core, then kill this instance by hand:
      // releaseFFmpeg skips the terminate if anything already swapped the
      // singleton out, and skipping it here would leave us hung after all.
      void releaseFFmpeg();
      ffmpeg.terminate();
    }, stallTimeoutMs);
  };
  ffmpeg.on("log", beat);
  ffmpeg.on("progress", beat);
  beat();
  try {
    return await ffmpeg.exec(args);
  } catch (err) {
    // The rejection we get here is `terminate()`'s, which describes our own
    // recovery rather than what went wrong. Say what the user saw instead.
    if (stalled) throw new Error(en["error.mediaEngineStalled"]);
    throw err;
  } finally {
    clearTimeout(timer);
    ffmpeg.off("log", beat);
    ffmpeg.off("progress", beat);
  }
}

/**
 * Expose `file` to ffmpeg via WORKERFS rather than copying it in.
 *
 * WORKERFS serves reads straight off the `Blob` — one `slice` plus a
 * `FileReaderSync` per avio block — so the media is never materialised as a
 * single ArrayBuffer. That is what makes multi-gigabyte imports possible at
 * all: a `Uint8Array` cannot exceed 2 GiB in Chrome, so `fetchFile`'s
 * `FileReader.readAsArrayBuffer` fails outright at exactly that size (measured:
 * 2040 MiB reads, 2048 MiB does not). It surfaces as the opaque "File could not
 * be read! Code=-1" from `@ffmpeg/util`, because a modern DOMException has no
 * legacy `.code` for the template to interpolate.
 *
 * Mounted as a named blob so the path we hand ffmpeg is always `input_video`,
 * whatever the user called their file. Read-only, which is all input needs.
 */
async function mountInput(ffmpeg: FFmpeg, file: File): Promise<string> {
  const { FFFSType } = await import("@ffmpeg/ffmpeg");
  try {
    await ffmpeg.createDir(MOUNT_DIR);
  } catch {
    // Already there from a previous file; the unmount in clearInput left it.
  }
  await ffmpeg.mount(
    FFFSType.WORKERFS,
    { blobs: [{ name: INPUT_NAME, data: file }] },
    MOUNT_DIR
  );
  inputMounted = true;
  return `${MOUNT_DIR}/${INPUT_NAME}`;
}

/** Release the previous input so a second file doesn't stack onto the first. */
async function clearInput(ffmpeg: FFmpeg): Promise<void> {
  if (!writtenFor) return;
  const wasMounted = inputMounted;
  writtenFor = null;
  inputMounted = false;
  try {
    if (wasMounted) await ffmpeg.unmount(MOUNT_DIR);
    else await ffmpeg.deleteFile(INPUT_NAME);
  } catch {
    // Nothing there to reclaim — mounting/writing the next input still works.
  }
}

export async function ensureInput(ffmpeg: FFmpeg, file: File): Promise<string> {
  if (writtenFor === file) return inputPath;
  await clearInput(ffmpeg);

  if (file.size > COPY_INPUT_MAX_BYTES) {
    try {
      inputPath = await mountInput(ffmpeg, file);
      writtenFor = file;
      return inputPath;
    } catch (err) {
      // No WORKERFS in this core, or the mount was rejected. Copying will
      // probably fail too at this size, but it fails with ffmpeg's own error
      // rather than ours, so let it try.
      console.warn("WORKERFS mount failed, copying input instead:", err);
      inputMounted = false;
    }
  }

  const { fetchFile } = await import("@ffmpeg/util");
  await ffmpeg.writeFile(INPUT_NAME, await fetchFile(file));
  writtenFor = file;
  inputPath = INPUT_NAME;
  return inputPath;
}

/** Where the picture-end scan writes its listing (lib/pictureEnd.ts). */
const PICTURE_LISTING = "picture_end.crc";

/** Where `input`'s picture ends (lib/pictureEnd.ts), read by this core; null for none, or should that fail. */
async function measureWasmPictureEnd(ffmpeg: FFmpeg, input: string, frameRate: FrameRate | null): Promise<number | null> {
  try {
    return await measurePictureEnd(
      async (args) => {
        try {
          if ((await execWithWatchdog(ffmpeg, args)) !== 0) return null;
          const data = await ffmpeg.readFile(PICTURE_LISTING, "utf8");
          return typeof data === "string" ? data : new TextDecoder().decode(data);
        } finally {
          await ffmpeg.deleteFile(PICTURE_LISTING).catch(() => {});
        }
      },
      input,
      PICTURE_LISTING,
      frameRate
    );
  } catch {
    return null;
  }
}

/**
 * Extract the audio track as mono 16 kHz float PCM — the exact format
 * Whisper expects, and what we render the timeline waveform from.
 * Works for both video and audio-only files. Resolves to null when the file
 * has no audio track — those still open for editing with an empty transcript.
 * Also notes the video's frame rate and where its picture ends.
 */
export async function extractAudio(file: File): Promise<Float32Array | null> {
  // Prefer the multi-threaded core for decode speed; getFFmpeg falls back to
  // the growable single-threaded build if the 1 GiB shared heap won't allocate.
  const ffmpeg = await getFFmpeg("mt");
  const input = await ensureInput(ffmpeg, file);
  const out = "audio.pcm";
  let sawAudioStream = false;
  let frameRate: FrameRate | null = null;
  const scan = createChannelScanParser();
  const logHandler = ({ message }: { type: string; message: string }) => {
    if (AUDIO_STREAM_RE.test(message)) sawAudioStream = true;
    frameRate ??= parseVideoFrameRate(message);
    scan.push(message);
  };
  ffmpeg.on("log", logHandler);
  let code: number;
  try {
    code = await execWithWatchdog(ffmpeg, extractAudioArgs(input, out));
  } finally {
    ffmpeg.off("log", logHandler);
  }
  if (frameRate) setVideoFrameRate(file, frameRate);
  setChannelStats(file, scan.result());
  if (code !== 0 && sawAudioStream) throw new Error(en["error.extractAudio"]);
  let samples: Float32Array | null = null;
  if (code === 0) {
    const data = (await ffmpeg.readFile(out)) as Uint8Array;
    await ffmpeg.deleteFile(out);
    // Copy into a fresh buffer so byteOffset/alignment is clean.
    if (data.byteLength >= 4) samples = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  }
  // With the audio out first: a scan that fails costs only the picture's end (the duration stands in).
  setPictureEnd(file, await measureWasmPictureEnd(ffmpeg, input, frameRate));
  return samples;
}

/**
 * Render the edited video: keep only `keepRanges` of the original media and
 * concatenate them. Re-encodes so cuts land exactly on word boundaries
 * rather than keyframes. `withAudio: false` renders a silent source, whose
 * missing [0:a] would otherwise fail the whole filtergraph. `captions` are
 * burned in with libass.
 */
export async function exportVideo(
  file: File,
  keepRanges: HeldRange[],
  editedDuration: number,
  onProgress: (ratio: number) => void,
  options: VideoExportOptions = {},
  captions: CaptionBurnIn | null = null,
  audio?: AudioRequest,
  chapters?: readonly Chapter[]
): Promise<Blob> {
  // The options go to buildVideoExport and the caption script whole, as the desktop's request does: their
  // defaults, and nothing dropped (the grid both are timed by needs the picture's end).
  const { withAudio = true } = options;
  if (keepRanges.length === 0) {
    throw new Error(en["error.nothingToExport"]);
  }
  // Growable heap: the MT core's fixed 1 GiB is what failed 1080p/original
  // exports (Discord: "ffmpeg not starting" in the desktop app; browser OK).
  const ffmpeg = await getFFmpeg(exportCoreKind());
  const input = await ensureInput(ffmpeg, file);
  const captionJob = captions ? await writeCaptionFiles(ffmpeg, captions, keepRanges, options) : null;
  const chaptersPath = await writeChapters(ffmpeg, chapters, editedDuration);
  try {
    const prepared = withAudio
      ? await prepareWasmAudio(ffmpeg, input, keepRanges, editedDuration, audio, onProgress, {
          measureShare: VIDEO_MEASURE_SHARE,
          failureKey: "error.videoExport",
        })
      : { graph: UNPROCESSED_AUDIO, progressStart: 0 };
    const plan = buildVideoExport(
      keepRanges,
      options,
      WASM_ENCODER_TUNING,
      captionJob?.files ?? null,
      prepared.graph,
      { sourcePath: input, chaptersPath }
    );
    return await renderPlan(ffmpeg, input, plan, editedDuration, (r) =>
      onProgress(renderProgress(prepared.progressStart, r)), "error.videoExport");
  } finally {
    await removeFiles(ffmpeg, [...(captionJob?.paths ?? []), ...ENVELOPE_PATHS, ...(chaptersPath ? [chaptersPath] : [])]);
  }
}

/**
 * Render an edited audio-only file: keep only `keepRanges` and concatenate
 * them. Works for both audio projects and the audio track of a video file.
 */
export async function exportAudio(
  file: File,
  keepRanges: HeldRange[],
  editedDuration: number,
  onProgress: (ratio: number) => void,
  { format = "m4a" }: AudioExportOptions = {},
  audio?: AudioRequest,
  chapters?: readonly Chapter[]
): Promise<Blob> {
  if (keepRanges.length === 0) {
    throw new Error(en["error.nothingToExport"]);
  }
  const ffmpeg = await getFFmpeg(exportCoreKind());
  const input = await ensureInput(ffmpeg, file);
  const chaptersPath = await writeChapters(ffmpeg, chapters, editedDuration);
  try {
    const prepared = await prepareWasmAudio(ffmpeg, input, keepRanges, editedDuration, audio, onProgress, {
      measureShare: AUDIO_MEASURE_SHARE,
      failureKey: "error.audioExport",
    });
    const plan = buildAudioExport(keepRanges, { format }, prepared.graph, { sourcePath: input, chaptersPath });
    return await renderPlan(ffmpeg, input, plan, editedDuration, (r) =>
      onProgress(renderProgress(prepared.progressStart, r)), "error.audioExport");
  } finally {
    await removeFiles(ffmpeg, [...ENVELOPE_PATHS, ...(chaptersPath ? [chaptersPath] : [])]);
  }
}

/** The gain, room-tone and bleep envelopes, in the order an export writes those it needs. */
const ENVELOPE_PATHS = [0, 1, 2].map((i) => `/audio_envelope_${i}.wav`);

/**
 * Share of the progress bar the loudness measuring pass takes: an ebur128
 * pass runs ~73× real time in this core, an AAC encode ~20× and a video
 * encode a few times real time.
 */
const VIDEO_MEASURE_SHARE = 0.05;
const AUDIO_MEASURE_SHARE = 0.2;

/** Run `args` to the end, collecting its log; resolves the exit code and the log. */
export async function execCollecting(
  ffmpeg: FFmpeg,
  args: string[],
  onTime?: (seconds: number) => void
): Promise<{ code: number; log: string }> {
  const lines: string[] = [];
  const logHandler = ({ message }: { type: string; message: string }) => lines.push(message);
  const progressHandler = ({ time }: { progress: number; time: number }) => {
    const seconds = progressSeconds(time);
    if (seconds !== null) onTime?.(seconds);
  };
  ffmpeg.on("log", logHandler);
  ffmpeg.on("progress", progressHandler);
  try {
    const code = await execWithWatchdog(ffmpeg, args);
    return { code, log: lines.join("\n") };
  } finally {
    ffmpeg.off("log", logHandler);
    ffmpeg.off("progress", progressHandler);
  }
}

/**
 * The export's audio graph (lib/audio/exportJob.ts) with this core doing the
 * I/O: the source's format from its input dump, the envelope into MEMFS, the
 * loudness measuring pass to the null muxer.
 */
async function prepareWasmAudio(
  ffmpeg: FFmpeg,
  input: string,
  keepRanges: HeldRange[],
  editedDuration: number,
  request: AudioRequest | undefined,
  onProgress: (ratio: number) => void,
  { measureShare, failureKey }: { measureShare: number; failureKey: "error.videoExport" | "error.audioExport" }
): Promise<PreparedAudio> {
  let written = 0;
  return prepareAudioGraph(
    request,
    keepRanges,
    {
      sourcePath: input,
      // No output: ffmpeg prints the input dump and exits non-zero, which is fine.
      probeSource: async () => (await execCollecting(ffmpeg, ["-i", input])).log,
      writeEnvelope: async (samples, rate) => {
        const path = ENVELOPE_PATHS[written++];
        await ffmpeg.writeFile(path, encodeFloatWav(samples, rate));
        return path;
      },
      measure: async (plan, onRatio) => {
        const { code, log } = await execCollecting(
          ffmpeg,
          ["-i", input, ...plan.inputArgs, "-filter_complex", plan.filter, ...plan.streamArgs, ...plan.codecArgs, "-"],
          (seconds) => onRatio(progressRatio(seconds, editedDuration))
        );
        if (code !== 0) throw new Error(en[failureKey]);
        return log;
      },
    },
    { measureShare, onProgress }
  );
}

/** Run an export plan to completion and read the result back out of MEMFS. */
async function renderPlan(
  ffmpeg: FFmpeg,
  input: string,
  plan: ExportPlan,
  editedDuration: number,
  onProgress: (ratio: number) => void,
  failureKey: "error.videoExport" | "error.audioExport"
): Promise<Blob> {
  const out = `output.${plan.ext}`;
  // A video export counts frames, which only the stats lines in the log carry;
  // an audio one, the output time both have (lib/ffmpegProgress.ts).
  const progress = wasmRenderProgress(plan.frames, editedDuration, onProgress);
  const logHandler = ({ message }: { type: string; message: string }) => progress.log(message);
  const progressHandler = ({ time }: { progress: number; time: number }) => progress.progress(time);
  ffmpeg.on("log", logHandler);
  ffmpeg.on("progress", progressHandler);
  try {
    const code = await execWithWatchdog(ffmpeg, [
      "-i", input,
      ...plan.inputArgs,
      "-filter_complex", plan.filter,
      ...plan.streamArgs,
      ...plan.codecArgs,
      "-y", out,
      ...(plan.extraOutputs ?? []),
    ]);
    if (code !== 0) throw new Error(en[failureKey]);
    const data = (await ffmpeg.readFile(out)) as Uint8Array;
    await ffmpeg.deleteFile(out);
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    return new Blob([buf as ArrayBuffer], { type: plan.mime });
  } finally {
    ffmpeg.off("log", logHandler);
    ffmpeg.off("progress", progressHandler);
  }
}
