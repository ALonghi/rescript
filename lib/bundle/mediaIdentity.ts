/**
 * Is this the same media file? Used when a project-only bundle is imported and
 * the user picks the media to relink: the project's word timings only make
 * sense against the exact file it was transcribed from.
 *
 * Compared: file name, size, duration and — when the bundle carries one — a
 * sample hash (SHA-256 of the first and last MiB plus the size), which tells a
 * renamed copy of the right file from a different file of the same length.
 */

/** Bytes hashed from each end of the file. */
const SAMPLE_BYTES = 1024 * 1024;

/**
 * How far apart two durations may be and still count as equal: the larger of
 * half a second and 0.5% of the length. Browsers read duration from container
 * metadata, and estimate it for some formats (VBR MP3 without a seek table),
 * so the same file can report slightly different lengths, more so when long.
 */
export function durationTolerance(seconds: number): number {
  return Math.max(0.5, Math.abs(seconds) * 0.005);
}

/**
 * `sha256:<hex>` of (first MiB ‖ last MiB ‖ size as decimal ASCII). Reads at
 * most 2 MiB. Null when Web Crypto isn't available (insecure context).
 */
export async function mediaSampleHash(blob: Blob): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const headEnd = Math.min(blob.size, SAMPLE_BYTES);
    const tailStart = Math.max(headEnd, blob.size - SAMPLE_BYTES);
    const sizeBytes = new TextEncoder().encode(String(blob.size));
    const data = await new Blob([
      blob.slice(0, headEnd),
      blob.slice(tailStart, blob.size),
      sizeBytes,
    ]).arrayBuffer();
    const digest = new Uint8Array(await subtle.digest("SHA-256", data));
    return `sha256:${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  } catch {
    return null;
  }
}

/**
 * Duration of a media file in seconds, read from its metadata by a detached
 * media element. Null when the browser can't tell (unsupported codec, no DOM)
 * or it takes longer than `timeoutMs`.
 */
export function probeMediaDuration(file: Blob, timeoutMs = 15_000): Promise<number | null> {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const isAudio = file.type.startsWith("audio/");
    const el = document.createElement(isAudio ? "audio" : "video");
    const url = URL.createObjectURL(file);
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      el.removeAttribute("src");
      el.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    el.preload = "metadata";
    el.muted = true;
    el.onloadedmetadata = () =>
      finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
    el.onerror = () => finish(null);
    el.src = url;
  });
}

/** What the bundle says the media is. */
export interface ExpectedMedia {
  name: string;
  size: number;
  /** Seconds. */
  duration: number;
  sampleHash?: string;
}

/** What the picked file turned out to be (null where it couldn't be measured). */
export interface ActualMedia {
  name: string;
  size: number;
  duration: number | null;
  sampleHash: string | null;
}

export interface MediaIdentityCheck {
  /**
   * - "match": same name, size and duration (and content, if checked).
   * - "renamed": everything but the name matches — the right file, renamed.
   * - "mismatch": size, duration or content differ; probably the wrong file.
   */
  verdict: "match" | "renamed" | "mismatch";
  name: boolean;
  size: boolean;
  /** Null when the duration couldn't be read. */
  duration: boolean | null;
  /** Null when there was no hash to compare. */
  content: boolean | null;
  expected: ExpectedMedia;
  actual: ActualMedia;
}

/** Compare a picked file against what the bundle expects. */
export function compareMediaIdentity(
  expected: ExpectedMedia,
  actual: ActualMedia
): MediaIdentityCheck {
  const name = actual.name === expected.name;
  const size = actual.size === expected.size;
  const duration =
    actual.duration === null
      ? null
      : Math.abs(actual.duration - expected.duration) <= durationTolerance(expected.duration);
  const content =
    expected.sampleHash && actual.sampleHash ? expected.sampleHash === actual.sampleHash : null;
  // Same size and the same bytes at both ends is far stronger evidence than a
  // length the browser may have estimated: a matching hash outvotes duration.
  const durationCounts = content !== true;
  const mismatch = !size || content === false || (durationCounts && duration === false);
  return {
    verdict: mismatch ? "mismatch" : name ? "match" : "renamed",
    name,
    size,
    duration,
    content,
    expected,
    actual,
  };
}

/** Measure `file` and compare it against `expected`. Reads at most 2 MiB plus metadata. */
export async function checkMediaIdentity(
  expected: ExpectedMedia,
  file: File,
  {
    probeDuration = probeMediaDuration,
  }: { probeDuration?: (file: File) => Promise<number | null> } = {}
): Promise<MediaIdentityCheck> {
  // Same size is a precondition for the hash to mean anything; skip the reads otherwise.
  const [duration, sampleHash] = await Promise.all([
    probeDuration(file),
    expected.sampleHash && file.size === expected.size ? mediaSampleHash(file) : null,
  ]);
  return compareMediaIdentity(expected, {
    name: file.name,
    size: file.size,
    duration,
    sampleHash,
  });
}
