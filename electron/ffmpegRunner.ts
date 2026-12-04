/**
 * Spawning and supervising the bundled native ffmpeg.
 *
 * Deliberately free of `electron` imports so tests can drive it with plain
 * Node (tests/native-ffmpeg-test.ts). The IPC surface lives in ./media.ts.
 */
import { spawn } from "node:child_process";
import { access, copyFile, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captionFontFiles, type CaptionBurnIn } from "../lib/captionAss";
import { captionScript } from "../lib/captionFrames";
import { FALLBACK_FONTS, type FallbackKey } from "../lib/captionFonts";
import { exportGrid, type CaptionFiles, type ExportPlan, type FrameRate, type HeldRange, type VideoExportOptions } from "../lib/exportArgs";
import { createProgressParser, type ProgressReport } from "../lib/ffmpegProgress";
import { measurePictureEnd } from "../lib/pictureEnd";

/**
 * Why a run didn't produce output.
 *
 * - `unavailable`: the binary is missing, can't execute on this machine, or
 *   crashed in a way that says the build itself is unusable here. The caller
 *   falls back to ffmpeg.wasm.
 * - `failed`: ffmpeg ran and rejected the job (non-zero exit). Falling back
 *   would only fail again, slower, so the error is shown instead.
 * - `cancelled`: we killed it.
 */
export type RunFailure = "unavailable" | "failed" | "cancelled";

export type RunOutcome =
  | { ok: true; stderrTail: string }
  | { ok: false; code: RunFailure; detail: string; stderrTail: string };

export interface RunOptions {
  /** Each `-progress` update: frames and seconds written. */
  onProgress?: (report: ProgressReport) => void;
  /** Each complete stderr line (ffmpeg's log). */
  onStderrLine?: (line: string) => void;
  signal?: AbortSignal;
  /** Working directory; relative paths in the filtergraph resolve against it. */
  cwd?: string;
  /** Variables added to (or overriding) this process's environment. */
  env?: Record<string, string>;
}

/** Encoders / filters the presets in lib/exportArgs.ts use — kept in step with scripts/fetch-ffmpeg.mjs. */
export const REQUIRED_ENCODERS = [
  "libx264",
  "libvpx-vp9",
  "libopus",
  "aac",
  "libmp3lame",
  "pcm_s16le",
];
export const REQUIRED_FILTERS = [
  "trim", "atrim", "concat", "scale", "split", "ass",
  // The frame grid (lib/videoGraph.ts): routing, timing and pacing.
  "segment", "select", "setpts", "tpad", "fps", "anullsrc",
  // Audio tools (lib/audio/exportGraph.ts).
  "amultiply", "aresample", "pan", "asplit", "afade", "volume", "alimiter", "ebur128", "join",
  "asetnsamples", "apad", "asetpts", "atempo", "adelay",
];

const STDERR_TAIL_BYTES = 64 * 1024;

/** Spawn errors that mean "this binary can't run here", not "this job failed". */
const UNAVAILABLE_SPAWN_ERRORS = new Set(["ENOENT", "EACCES", "EPERM", "ENOEXEC", "EBADARCH"]);

/** Signals a healthy ffmpeg doesn't die from: a build the CPU or OS can't run. */
const CRASH_SIGNALS = new Set(["SIGILL", "SIGSEGV", "SIGBUS", "SIGTRAP"]);

/** Windows NTSTATUS exit codes for the same: access violation, illegal instruction. */
const WINDOWS_CRASH_CODES = new Set([0xc0000005, 0xc000001d, 0xc0000135, 0xc000007b]);

const OS_DIR: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "mac",
  win32: "win",
  linux: "linux",
};

export function binaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
}

export interface ResolveOptions {
  packaged: boolean;
  /** `process.resourcesPath` — extraResources land in `<resources>/ffmpeg/`. */
  resourcesPath: string;
  /** Repo root, for dev builds (scripts/fetch-ffmpeg.mjs writes build/ffmpeg/). */
  repoRoot: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Where the ffmpeg binary should be, or null when native media is switched off.
 * `RESCRIPT_FFMPEG_PATH` points at a specific binary; `RESCRIPT_MEDIA_ENGINE=wasm`
 * forces the in-browser engine (both for debugging and support).
 */
export function resolveBinary({
  packaged,
  resourcesPath,
  repoRoot,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
}: ResolveOptions): string | null {
  if (env.RESCRIPT_MEDIA_ENGINE === "wasm") return null;
  if (env.RESCRIPT_FFMPEG_PATH) return env.RESCRIPT_FFMPEG_PATH;
  const name = binaryName(platform);
  if (packaged) return join(resourcesPath, "ffmpeg", name);
  const os = OS_DIR[platform];
  if (!os) return null;
  return join(repoRoot, "build", "ffmpeg", `${os}-${arch}`, name);
}

/**
 * Where the bundled caption fonts are: shipped beside ffmpeg as
 * extraResources in a packaged app (an asar archive is no use to ffmpeg),
 * straight from the repo in dev.
 */
export function resolveCaptionFontsDir({
  packaged,
  resourcesPath,
  repoRoot,
}: Pick<ResolveOptions, "packaged" | "resourcesPath" | "repoRoot">): string {
  return packaged
    ? join(resourcesPath, "caption-fonts")
    : join(repoRoot, "assets", "caption-fonts");
}

/** What running a caption export needs beyond its argv. */
export interface CaptionJob {
  /** Paths for the filtergraph, relative to `cwd`. */
  files: CaptionFiles;
  cwd: string;
  env: Record<string, string>;
  /** Delete the job directory. */
  dispose: () => Promise<void>;
}

/** The caption script's name in its job directory. */
const CAPTION_SCRIPT = "captions.ass";

function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Lay out a caption export of `ranges` with `options` in `dir` (created;
 * `dispose()` removes it): the ASS script, timed by the export's frames
 * (lib/captionFrames.ts), the fonts it uses, and a fontconfig file that
 * knows only those.
 * ffmpeg then runs with `dir` as its working directory, so the
 * filtergraph names the files by plain relative names whatever the temp path
 * looks like (`C:\Users\…` needs no escaping).
 *
 * The bundled builds link a static fontconfig, which otherwise reads the
 * host's /etc/fonts (logging errors about syntax it predates) and on first
 * use builds a cache of every system font — seconds to minutes. Pointing it
 * at a private config keeps startup instant and the output identical to
 * ffmpeg.wasm, which only ever sees the bundled fonts.
 */
export async function prepareCaptionJob(
  dir: string,
  burnIn: CaptionBurnIn,
  fontsDir: string,
  ranges: readonly HeldRange[],
  options: VideoExportOptions
): Promise<CaptionJob> {
  const dispose = () => rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    return await layOutCaptionJob(dir, burnIn, fontsDir, ranges, options, dispose);
  } catch (err) {
    await dispose();
    throw err;
  }
}

async function layOutCaptionJob(
  dir: string,
  burnIn: CaptionBurnIn,
  fontsDir: string,
  ranges: readonly HeldRange[],
  options: VideoExportOptions,
  dispose: () => Promise<void>
): Promise<CaptionJob> {
  const fonts = join(dir, "fonts");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- inside the job dir the main process just made (tempPath), never a renderer path
  await mkdir(fonts, { recursive: true });
  // The Noto fallbacks are fetched at build time; without one (a dev checkout
  // that couldn't download it) its script draws as boxes rather than failing
  // the export.
  const unavailable = new Set<FallbackKey>();
  for (const font of FALLBACK_FONTS) {
    if (!font.downloaded) continue;
    const there = await access(join(fontsDir, font.file)).then(
      () => true,
      () => false
    );
    if (!there) unavailable.add(font.key);
  }
  for (const file of captionFontFiles(burnIn, { unavailable })) {
    await copyFile(join(fontsDir, file), join(fonts, file));
  }
  const script = captionScript(burnIn, ranges, exportGrid(ranges, options), { unavailable });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- inside the job dir the main process just made (tempPath), never a renderer path
  await writeFile(join(dir, CAPTION_SCRIPT), script, "utf8");
  const config = join(dir, "fonts.conf");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- inside the job dir the main process just made (tempPath), never a renderer path
  await writeFile(
    config,
    [
      `<?xml version="1.0"?>`,
      `<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">`,
      `<fontconfig>`,
      `  <dir>${xmlEscape(fonts)}</dir>`,
      `  <cachedir>${xmlEscape(join(dir, "fontconfig-cache"))}</cachedir>`,
      `</fontconfig>`,
      ``,
    ].join("\n"),
    "utf8"
  );
  return {
    files: { assPath: CAPTION_SCRIPT, fontsDir: "fonts", displaySize: burnIn.track.frame },
    cwd: dir,
    env: { FONTCONFIG_FILE: config },
    dispose,
  };
}

/** Keeps only the last `limit` characters of everything appended. */
class Tail {
  private text = "";
  constructor(private readonly limit: number) {}
  push(chunk: string) {
    this.text += chunk;
    if (this.text.length > this.limit * 2) this.text = this.text.slice(-this.limit);
  }
  toString() {
    return this.text.slice(-this.limit);
  }
}

function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n|\r/);
    pending = lines.pop() ?? "";
    for (const line of lines) if (line) onLine(line);
  };
}

/**
 * Run ffmpeg with `args` (inputs, filters, outputs) and settle once the
 * process has fully exited and released its files.
 *
 * Settles on `close`, not `exit`: on Windows the output handle is only
 * released once the pipes close, and renaming the file before then fails.
 */
export function runFFmpeg(
  bin: string,
  args: string[],
  { onProgress, onStderrLine, signal, cwd, env }: RunOptions = {}
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const stderr = new Tail(STDERR_TAIL_BYTES);
    if (signal?.aborted) {
      resolve({ ok: false, code: "cancelled", detail: "cancelled", stderrTail: "" });
      return;
    }
    let settled = false;
    let cancelled = false;
    let spawnError: NodeJS.ErrnoException | null = null;
    const settle = (outcome: RunOutcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const child = spawn(
      bin,
      ["-hide_banner", "-nostdin", "-nostats", "-progress", "pipe:1", ...args],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
        ...(env ? { env: { ...process.env, ...env } } : {}),
      }
    );

    const onAbort = () => {
      cancelled = true;
      child.kill("SIGKILL");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    if (onProgress) child.stdout.on("data", createProgressParser(onProgress));
    const splitStderr = onStderrLine ? lineSplitter(onStderrLine) : null;
    child.stderr.on("data", (chunk: string) => {
      stderr.push(chunk);
      splitStderr?.(chunk);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      // Either the spawn itself failed (then `close` may never fire) or a pipe
      // errored on a live process (then `close` follows and reports the exit).
      spawnError = err;
      if (child.pid === undefined) {
        settle({
          ok: false,
          code: UNAVAILABLE_SPAWN_ERRORS.has(err.code ?? "") ? "unavailable" : "failed",
          detail: `spawn ${err.code ?? "error"}: ${err.message}`,
          stderrTail: stderr.toString(),
        });
      }
    });

    child.on("close", (code, killSignal) => {
      const tail = stderr.toString();
      if (cancelled) {
        settle({ ok: false, code: "cancelled", detail: "cancelled", stderrTail: tail });
      } else if (code === 0) {
        settle({ ok: true, stderrTail: tail });
      } else if (killSignal) {
        settle({
          ok: false,
          code: CRASH_SIGNALS.has(killSignal) ? "unavailable" : "failed",
          detail: `ffmpeg killed by ${killSignal}`,
          stderrTail: tail,
        });
      } else {
        const exit = code ?? -1;
        settle({
          ok: false,
          code: WINDOWS_CRASH_CODES.has(exit >>> 0) ? "unavailable" : "failed",
          detail: spawnError
            ? `ffmpeg exited ${exit} (${spawnError.message})`
            : `ffmpeg exited ${exit}`,
          stderrTail: tail,
        });
      }
    });
  });
}

/**
 * Native export argv for `plan`, reading the filtergraph from `graphPath`.
 *
 * The graph goes in a file: every kept range adds ~130 characters, and a
 * transcript with its filler words removed easily has hundreds of ranges —
 * past Windows' 32K command-line limit at about 250 of them. `-filter_complex_script` is the spelling
 * every bundled build (6.0–7.x) understands.
 */
export function nativeExportArgs(
  input: string,
  graphPath: string,
  plan: ExportPlan,
  out: string,
  { hardwareDecode = false }: { hardwareDecode?: boolean } = {}
): string[] {
  return [
    // Decoded frames still come back to system memory (no
    // -hwaccel_output_format), so the CPU filtergraph works unchanged, and a
    // stream VideoToolbox can't decode quietly falls back to software.
    ...(hardwareDecode ? ["-hwaccel", "videotoolbox"] : []),
    "-i", input,
    // The gain envelope, when the audio is processed (lib/audio/exportGraph.ts).
    ...plan.inputArgs,
    "-filter_complex_script", graphPath,
    ...plan.streamArgs,
    ...plan.codecArgs,
    // Cheap insurance against "Too many packets buffered" when one stream of
    // a long multi-cut graph runs ahead of the other.
    "-max_muxing_queue_size", "1024",
    "-y", out,
    ...(plan.extraOutputs ?? []),
  ];
}

/** ffmpeg's log says the disk filled up mid-render — retrying won't help. */
export function isNoSpace(stderr: string): boolean {
  return /No space left on device|ENOSPC|There is not enough space/i.test(stderr);
}

/** One way of running a job; {@link runAttempts} tries them in order. */
export interface RunAttempt {
  /** Short description for the fallback report, e.g. "videotoolbox". */
  label: string;
  args: string[];
}

export interface AttemptsOutcome {
  outcome: RunOutcome;
  /** Index into the attempts of the run that produced `outcome`. */
  used: number;
  /** Why each earlier attempt was abandoned (label, detail, stderr tail). */
  fallbacks: string[];
}

/**
 * Run `attempts` in order until one succeeds: the hardware-accelerated
 * command first, then the plain software one. Anything an attempt left
 * behind is the caller's to clear in `beforeRetry` (a partial output file,
 * the progress bar).
 *
 * Cancellation and a full disk end the run immediately — the next attempt
 * would only be cancelled or run out of space too.
 */
export async function runAttempts(
  bin: string,
  attempts: RunAttempt[],
  { beforeRetry, ...options }: RunOptions & { beforeRetry?: () => Promise<void> | void } = {}
): Promise<AttemptsOutcome> {
  const fallbacks: string[] = [];
  for (let i = 0; ; i++) {
    const outcome = await runFFmpeg(bin, attempts[i].args, options);
    const last = i === attempts.length - 1;
    if (
      outcome.ok ||
      last ||
      outcome.code === "cancelled" ||
      isNoSpace(outcome.stderrTail)
    ) {
      return { outcome, used: i, fallbacks };
    }
    fallbacks.push(
      `${attempts[i].label}: ${outcome.detail}\n${outcome.stderrTail.slice(-2000)}`
    );
    await beforeRetry?.();
  }
}

/** The first video stream of a file, as ffmpeg's input dump describes it. */
export interface VideoStreamInfo {
  codec: string;
  pixFmt: string;
  width: number;
  height: number;
}

/**
 * Pick the first real video stream out of `ffmpeg -i` log output — skipping
 * cover art, which audio files carry as an "(attached pic)" mjpeg stream.
 * The pixel format's parenthesised colour info can hold commas and slashes
 * (`yuv420p10le(tv, bt2020nc/bt2020/arib-std-b67)` on iPhone HDR), so it is
 * skipped as a unit.
 */
export function parseVideoStream(log: string): VideoStreamInfo | null {
  for (const line of log.split(/\r?\n/)) {
    if (/\(attached pic\)/.test(line)) continue;
    const m = /Stream #\d+:\d+.*?: Video: (\w+)[^,]*, (\w+)(?:\([^)]*\))?, (\d+)x(\d+)/.exec(
      line
    );
    if (m) {
      return { codec: m[1], pixFmt: m[2], width: Number(m[3]), height: Number(m[4]) };
    }
  }
  return null;
}

/**
 * Where `path`'s picture ends, in seconds (lib/pictureEnd.ts), or null for
 * none (audio only, or unreadable): ffmpeg's listing of its last packets,
 * written to `listing` and removed again. `frameRate` times a last frame
 * with no duration.
 */
export async function probePictureEnd(
  bin: string,
  path: string,
  listing: string,
  { signal, frameRate = null }: { signal?: AbortSignal; frameRate?: FrameRate | null } = {}
): Promise<number | null> {
  try {
    return await measurePictureEnd(
      async (args) => {
        try {
          const outcome = await runFFmpeg(bin, args, { signal });
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- a temp path the main process made (tempPath), never a renderer path
          return outcome.ok ? await readFile(listing, "utf8") : null;
        } finally {
          // eslint-disable-next-line security/detect-non-literal-fs-filename -- the same temp path
          await unlink(listing).catch(() => {});
        }
      },
      path,
      listing,
      frameRate
    );
  } catch {
    return null;
  }
}

/** Describe `path`'s video stream (null for audio-only or unreadable files). */
export async function probeVideoStream(
  bin: string,
  path: string
): Promise<VideoStreamInfo | null> {
  const lines: string[] = [];
  // No output: ffmpeg prints the input dump and exits non-zero, which is fine.
  await runFFmpeg(bin, ["-i", path], { onStderrLine: (line) => lines.push(line) });
  return parseVideoStream(lines.join("\n"));
}

/**
 * Codecs worth decoding on the GPU (macOS VideoToolbox). Measured on an M1
 * Pro, per 20–30 s clip:
 *
 *   - HEVC (every iPhone since 2017): 4K 10-bit 3.2 s hardware vs 19.1 s
 *     software; 1080p 1.1 s vs 3.9 s.
 *   - ProRes 4K: 3.2 s vs 4.2 s.
 *   - H.264: hardware is *slower* at every size (4K 7.0 s vs 3.9 s) —
 *     software H.264 is cheap and threads well, so it's left alone.
 *
 * AV1 has a hardware decoder on M3 and later; elsewhere VideoToolbox declines
 * it and ffmpeg falls back to software like it does for any other codec.
 */
const HARDWARE_DECODE_CODECS = new Set(["hevc", "prores", "av1"]);

export function wantsHardwareDecode(
  info: VideoStreamInfo | null,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === "darwin" && info !== null && HARDWARE_DECODE_CODECS.has(info.codec);
}

/**
 * Whether the Mac's hardware H.264 encoder takes the constant-quality setting
 * the export uses. False on Intel Macs (no constant-quality VideoToolbox) and
 * anywhere VideoToolbox can't open a session, so those keep libx264.
 */
export async function probeHardwareEncoder(
  bin: string,
  quality: number,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  if (platform !== "darwin") return false;
  const outcome = await runFFmpeg(bin, [
    "-f", "lavfi", "-i", "color=s=256x144:r=30:d=0.2",
    "-c:v", "h264_videotoolbox", "-q:v", String(quality),
    "-pix_fmt", "yuv420p", "-f", "null", "-",
  ]);
  return outcome.ok;
}

export type ProbeOutcome =
  | { ok: true; version: string }
  | { ok: false; detail: string };

/**
 * Check that `bin` starts and carries everything the export presets need. A
 * build without, say, libvpx would otherwise only fail once someone picks WebM.
 */
export async function probeFFmpeg(bin: string): Promise<ProbeOutcome> {
  const collect = async (flag: string) => {
    const lines: string[] = [];
    const outcome = await runRawFFmpeg(bin, [flag], lines);
    return { outcome, text: lines.join("\n") };
  };
  const version = await collect("-version");
  if (!version.outcome.ok) return { ok: false, detail: version.outcome.detail };
  const encoders = await collect("-encoders");
  const filters = await collect("-filters");
  const has = (text: string, name: string) =>
    new RegExp(`^\\s*\\S+\\s+${name}\\s`, "m").test(text);
  const missing = [
    ...REQUIRED_ENCODERS.filter((n) => !has(encoders.text, n)).map((n) => `encoder ${n}`),
    ...REQUIRED_FILTERS.filter((n) => !has(filters.text, n)).map((n) => `filter ${n}`),
  ];
  if (missing.length > 0) return { ok: false, detail: `missing ${missing.join(", ")}` };
  return { ok: true, version: version.text.split("\n")[0] ?? "" };
}

/** Run an informational command (`-version`, `-encoders`) and capture stdout. */
function runRawFFmpeg(
  bin: string,
  args: string[],
  lines: string[]
): Promise<{ ok: true } | { ok: false; detail: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: { ok: true } | { ok: false; detail: string }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn(bin, ["-hide_banner", ...args], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", lineSplitter((line) => lines.push(line)));
    child.on("error", (err: NodeJS.ErrnoException) => {
      settle({ ok: false, detail: `spawn ${err.code ?? "error"}: ${err.message}` });
    });
    child.on("close", (code, signal) => {
      if (code === 0) settle({ ok: true });
      else settle({ ok: false, detail: `ffmpeg ${args.join(" ")} exited ${signal ?? code}` });
    });
  });
}
