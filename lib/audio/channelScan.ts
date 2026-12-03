/**
 * Per-channel health of the source's audio, read while the app extracts its
 * mono 16 kHz PCM anyway: an `astats` filter in front of the downmix sees
 * every channel at the source's own rate (clipping and one-sided recordings
 * both vanish in the downmix), and costs nothing next to the decode.
 *
 * Measured on ffmpeg.wasm 5.1.4 and native 7.0.2, which print the same lines
 * except astats' own "Noise floor" (a number on one, -inf on the other),
 * which is why this doesn't read it: the noise floor comes from the
 * transcript's pauses instead (lib/audio/pauseNoise.ts).
 *
 * Dependency-free (compiled into the Electron main process).
 */

export interface ChannelStats {
  /** dBFS; -Infinity for digital silence. */
  rmsDb: number;
  peakDb: number;
  /** How many times the channel reached its peak. */
  peakCount: number;
  /** Consecutive samples held at the peak (astats' flat factor): flattened tops. */
  flatFactor: number;
}

/** The filter the extraction runs ahead of its downmix. */
export const CHANNEL_SCAN_FILTER =
  "astats=measure_overall=none:measure_perchannel=RMS_level+Peak_level+Peak_count+Flat_factor";

/** More channels than any source the app accepts (22.2 is 24). */
const MAX_CHANNELS = 64;

function parseDb(text: string): number {
  const t = text.trim();
  if (t === "-inf") return -Infinity;
  if (t === "inf") return Infinity;
  return Number(t);
}

/**
 * Collects astats' per-channel lines from an ffmpeg log, one line at a time
 * (each engine hands its log over line by line). `result` is null until a
 * complete block has been seen.
 */
export function createChannelScanParser(): {
  push(line: string): void;
  result(): ChannelStats[] | null;
} {
  const channels: Array<Partial<ChannelStats>> = [];
  let current: Partial<ChannelStats> | null = null;
  return {
    push(line) {
      const at = line.indexOf("] ");
      if (!line.includes("astats") || at < 0) return;
      const body = line.slice(at + 2);
      const channel = /^Channel: (\d+)/.exec(body);
      if (channel) {
        const index = Number(channel[1]) - 1;
        if (index < 0 || index >= MAX_CHANNELS) return;
        current = channels[index] = {};
        return;
      }
      if (!current) return;
      const m = /^(RMS level dB|Peak level dB|Peak count|Flat factor): (\S+)/.exec(body);
      if (!m) return;
      const value = parseDb(m[2]);
      if (m[1] === "RMS level dB") current.rmsDb = value;
      else if (m[1] === "Peak level dB") current.peakDb = value;
      else if (m[1] === "Peak count") current.peakCount = value;
      else current.flatFactor = value;
    },
    result() {
      if (channels.length === 0) return null;
      const out: ChannelStats[] = [];
      for (const c of channels) {
        if (!c) return null;
        const { rmsDb, peakDb, peakCount, flatFactor } = c;
        if ([rmsDb, peakDb, peakCount, flatFactor].some((v) => typeof v !== "number" || Number.isNaN(v))) {
          return null;
        }
        out.push({ rmsDb, peakDb, peakCount, flatFactor } as ChannelStats);
      }
      return out;
    },
  };
}

/** Channel stats that crossed a process boundary; null for anything malformed. */
export function parseChannelStats(value: unknown): ChannelStats[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHANNELS) return null;
  const out: ChannelStats[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { rmsDb, peakDb, peakCount, flatFactor } = item as Record<string, unknown>;
    const ok = [rmsDb, peakDb, peakCount, flatFactor].every(
      (v) => typeof v === "number" && !Number.isNaN(v)
    );
    if (!ok) return null;
    out.push({ rmsDb, peakDb, peakCount, flatFactor } as ChannelStats);
  }
  return out;
}

/**
 * How much quieter the dead side of a one-sided recording is. A single mic in
 * input 1 of a two-input interface leaves the other side at its own hiss,
 * 40–60 dB down; real stereo, even a wide one, stays within ~10 dB.
 */
export const ONE_SIDED_GAP_DB = 20;

export interface OneSided {
  /** The channel the voice is on. */
  live: 0 | 1;
  /** How much quieter the other side is, dB. */
  gapDb: number;
}

/** A stereo recording with the voice on one side only, or null. */
export function detectOneSided(stats: readonly ChannelStats[] | null): OneSided | null {
  if (!stats || stats.length !== 2) return null;
  const [l, r] = stats;
  const floor = (db: number) => (Number.isFinite(db) ? db : -150);
  const left = floor(l.rmsDb);
  const right = floor(r.rmsDb);
  const gapDb = Math.abs(left - right);
  // A silent track overall isn't "one-sided".
  if (gapDb < ONE_SIDED_GAP_DB || Math.max(left, right) < -70) return null;
  return { live: left >= right ? 0 : 1, gapDb: Math.round(gapDb) };
}

/**
 * How far the editor's loudness estimate reads under a one-sided recording's
 * real loudness, in dB; 0 for any other recording.
 *
 * The estimate comes from ffmpeg's `-ac 1` downmix, which averages the
 * channels, plus 3 dB for the stereo pair it stands in for: exact for
 * mono and dual-mono. A one-sided recording averages to half its live
 * channel (-6.02 dB), so it reads 3.01 dB low as recorded (BS.1770 counts its
 * one live channel), and 6.02 dB low once centred (both channels carry the
 * voice). Measured on speech: -24.6 LUFS as recorded and -21.5 centred, where
 * the estimate read -27.9.
 */
export function downmixLoudnessOffsetDb(stats: readonly ChannelStats[] | null, centred: boolean): number {
  if (!detectOneSided(stats)) return 0;
  return centred ? 20 * Math.log10(2) : 10 * Math.log10(2);
}

/** A peak within this of full scale counts as reaching it. */
const FULL_SCALE_DB = -0.1;
/** More peak hits than a normalised recording (which reaches its peak once or twice). */
const CLIPPED_PEAK_COUNT = 20;

/**
 * Whether a channel clipped: it hit full scale, and either hit it often or
 * sat on it for consecutive samples. A file normalised to 0 dBFS touches full
 * scale once or twice and passes.
 */
export function isClipped(c: ChannelStats): boolean {
  if (!(c.peakDb >= FULL_SCALE_DB)) return false;
  return c.peakCount >= CLIPPED_PEAK_COUNT || c.flatFactor > 1;
}
