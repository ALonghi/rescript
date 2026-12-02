/**
 * What a muted span sounds like. A mute (lib/audio/regions.ts) takes the
 * sound to digital silence, which is audibly different from the room the
 * rest of the recording was made in. So muted spans are filled with room
 * tone — a loop of the pause the denoiser learns from, processed exactly as
 * the recording is — and a bleep can be laid over them.
 *
 * Both are level curves in original media time, like the gain curve: zero
 * outside muted spans, ramping in over the same 10 ms the mute ramps out
 * over, so the recording crossfades into its own room tone. The export
 * multiplies a looped room-tone cycle and a 1 kHz tone by them and mixes
 * them in after the gain curve; the preview drives two Web Audio gain nodes
 * from the same curves.
 *
 * Dependency-free (compiled into the Electron main process).
 */
import { clarityFilters, type CleanupRequest } from "./cleanupGraph";
import { dbToGain, gainAt, REGION_RAMP_S, type GainCurve } from "./envelope";
import type { VolumeRegion } from "./regions";

/** A bleep laid over muted words, original media seconds. */
export interface BleepRegion {
  id: number;
  start: number;
  end: number;
}

/** Bleep pitch: the broadcast standard. */
export const BLEEP_HZ = 1000;
/** The bleep sits this far under the speaker's typical level: unmistakable, not painful. */
const BLEEP_UNDER_SPEECH_DB = 3;
/** Peak amplitude of ffmpeg's `sine` source, which the export's curve scales up from. */
export const FFMPEG_SINE_AMPLITUDE = 1 / 8;

export interface FillInput {
  regions: readonly VolumeRegion[];
  bleeps: readonly BleepRegion[];
  /** The leveling part of the gain curve, so filled spans sit at their neighbours' level. */
  leveling: GainCurve | null;
  /** Whether there's a room-tone sample to fill with. */
  roomTone: boolean;
  /** Typical speech level, dBFS (lib/audio/pauseNoise.ts); null when unknown. */
  speechLevelDb: number | null;
}

/** Curves for the two fills. A null curve means that fill does nothing. */
export interface FillCurves {
  /** Gain of the looped room tone. */
  roomTone: GainCurve | null;
  /** Peak amplitude of the 1 kHz tone, as a fraction of full scale. */
  bleep: GainCurve | null;
}

/** Spans covered by both `a` and `b` (each sorted, non-overlapping within itself). */
function intersect(
  a: ReadonlyArray<{ start: number; end: number }>,
  b: ReadonlyArray<{ start: number; end: number }>
): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const x of a) {
    for (const y of b) {
      const start = Math.max(x.start, y.start);
      const end = Math.min(x.end, y.end);
      if (end - start > 1e-6) out.push({ start, end });
    }
  }
  return out.sort((p, q) => p.start - q.start);
}

/**
 * Level held across each span, ramping over {@link REGION_RAMP_S} centred on
 * its edges (the same ramp the mute takes), zero elsewhere.
 */
function spanCurve(spans: ReadonlyArray<{ start: number; end: number; level: number }>): GainCurve | null {
  if (spans.length === 0) return null;
  const half = REGION_RAMP_S / 2;
  const times: number[] = [0];
  const gains: number[] = [0];
  const push = (t: number, g: number) => {
    const at = Math.max(0, t);
    const last = times.length - 1;
    if (at <= times[last] + 1e-9) {
      gains[last] = g;
      return;
    }
    times.push(at);
    gains.push(g);
  };
  spans.forEach((s, i) => {
    const prev = spans[i - 1];
    const next = spans[i + 1];
    let inner0 = s.start + half;
    let inner1 = s.end - half;
    if (inner0 > inner1) inner0 = inner1 = (s.start + s.end) / 2;
    if (!prev || s.start - prev.end > REGION_RAMP_S) push(s.start - half, 0);
    push(inner0, s.level);
    push(inner1, s.level);
    if (!next || next.start - s.end > REGION_RAMP_S) push(s.end + half, 0);
  });
  return { times, gains };
}

/** The room-tone and bleep curves for the project's mutes and bleeps. */
export function fillCurves({ regions, bleeps, leveling, roomTone, speechLevelDb }: FillInput): FillCurves {
  const muted = regions.filter((r) => r.muted).sort((a, b) => a.start - b.start);
  const levelAt = (s: { start: number; end: number }) => gainAt(leveling, (s.start + s.end) / 2);
  const tone = roomTone
    ? spanCurve(muted.map((m) => ({ start: m.start, end: m.end, level: levelAt(m) })))
    : null;
  // A bleep sounds only where the words are muted, so unmuting brings the words back without it.
  const peak = dbToGain((speechLevelDb ?? -26) - BLEEP_UNDER_SPEECH_DB) * Math.SQRT2;
  const bleeped = intersect(
    [...bleeps].sort((a, b) => a.start - b.start),
    muted
  );
  const bleep = spanCurve(bleeped.map((s) => ({ ...s, level: Math.min(0.9, peak * levelAt(s)) })));
  return { roomTone: tone, bleep };
}

/**
 * Parts turning the noise-sample input into one cycle of room tone, `[to]`:
 * the pause played forwards then backwards (so the loop has no seam), put
 * through the same centring, noise reduction and clarity as the recording,
 * so it sounds like the recording's own pauses. Three cycles are processed
 * and the middle one kept, which leaves out the filters' start-up and the
 * denoiser's learning pass. Shared by the export and the preview, which
 * renders `[to]` to a file and loops it.
 */
export function roomToneCycleParts(
  request: CleanupRequest,
  sample: { start: number; end: number },
  input: { label: string; format: string },
  to: string
): string[] {
  const length = sample.end - sample.start;
  const p = length.toFixed(3);
  const centre =
    request.centreFrom !== undefined
      ? `pan=stereo|c0=c${request.centreFrom}|c1=c${request.centreFrom}`
      : null;
  const prep = [input.format, centre].filter(Boolean).join(",");
  const parts = [
    `${input.label}${prep ? `${prep},` : ""}apad=whole_dur=${p},atrim=duration=${p},asetpts=PTS-STARTPTS,asplit[rtf][rtb]`,
    "[rtb]areverse[rtr]",
    "[rtf][rtr]concat=n=2:v=0:a=1,asplit=3[rt1][rt2][rt3]",
  ];
  const chain = ["concat=n=3:v=0:a=1"];
  let skip = 2 * length;
  if (request.denoise) {
    const { reductionDb, floorDb } = request.denoise;
    chain.push(
      "apad=pad_dur=0.025",
      `asendcmd=c='0 afftdn@rt sn start;${p} afftdn@rt sn stop'`,
      `afftdn@rt=nr=${reductionDb}:nf=${floorDb}`
    );
    skip += 0.025;
  }
  if (request.clarity) chain.push(...clarityFilters(request.clarity));
  chain.push(`atrim=start=${skip.toFixed(4)}:duration=${(2 * length).toFixed(4)}`, "asetpts=PTS-STARTPTS");
  parts.push(`[rt1][rt2][rt3]${chain.join(",")}${to}`);
  return parts;
}

/** Bleep regions from a saved project; malformed entries are dropped. */
export function normalizeBleeps(raw: unknown): BleepRegion[] {
  if (!Array.isArray(raw)) return [];
  const out: BleepRegion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { id, start, end } = item as Record<string, unknown>;
    if (typeof start !== "number" || typeof end !== "number") continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    out.push({ id: typeof id === "number" && Number.isSafeInteger(id) ? id : 0, start, end });
  }
  let next = out.reduce((m, b) => Math.max(m, b.id), 0) + 1;
  const seen = new Set<number>();
  return out
    .map((b) => (b.id > 0 && !seen.has(b.id) ? (seen.add(b.id), b) : { ...b, id: next++ }))
    .sort((a, b) => a.start - b.start);
}
