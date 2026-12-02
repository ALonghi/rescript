import { formatTime } from "@/lib/edits";
import type { ClipSegment, TimeRange } from "@/lib/types";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { peakBetween, type WaveformPeaks } from "@/lib/waveform";
import { RULER_H, SELECTION_INSET, SELECTION_RADIUS, WORDBAR_H } from "./geometry";

/** Share of the waveform lane a full-scale (±1) signal fills, leaving a margin. */
const WAVE_LANE_FILL = 0.9;
const TICK_STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

/** Everything the canvas shows, as plain data. */
export type TimelineScene = {
  /** Canvas size in CSS pixels. */
  width: number;
  height: number;
  /** Pixels per second, and how far the view is scrolled (px). */
  pps: number;
  scrollLeft: number;
  duration: number;
  waveform: WaveformPeaks | null;
  cuts: TimeRange[];
  clips: ClipSegment[];
  selectedClipIndex: number | null;
  hoveredClipIndex: number | null;
  selectedCutIndex: number | null;
  hoveredCutIndex: number | null;
  dark: boolean;
};

/** Canvas path for a rounded rect (used to keep cut fills inside the selection ring). */
function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (radius <= 0 || w <= 0 || h <= 0) {
    ctx.rect(x, y, Math.max(0, w), Math.max(0, h));
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Draw ruler + waveform + cut overlay + clip tint for the visible window onto
 * a context already scaled to CSS pixels.
 */
export function paintTimeline(ctx: CanvasRenderingContext2D, scene: TimelineScene): void {
  const {
    width,
    height,
    pps,
    scrollLeft,
    duration,
    waveform,
    cuts,
    clips,
    selectedClipIndex,
    hoveredClipIndex,
    selectedCutIndex,
    hoveredCutIndex,
    dark,
  } = scene;
  ctx.clearRect(0, 0, width, height);

  const trackTop = RULER_H + WORDBAR_H;
  const trackH = height - trackTop;
  const midY = trackTop + trackH / 2;

  // Soft track wash
  ctx.fillStyle = dark ? "#09090b" : "#fafafa";
  ctx.fillRect(0, trackTop, width, trackH);

  // Ruler
  ctx.fillStyle = dark ? "#71717a" : "#a1a1aa";
  ctx.font = "9px ui-sans-serif, system-ui";
  ctx.textBaseline = "top";
  const step = TICK_STEPS.find((s) => s * pps >= 70) ?? TICK_STEPS[TICK_STEPS.length - 1];
  const firstTick = Math.floor(scrollLeft / pps / step) * step;
  for (let t = firstTick; t <= (scrollLeft + width) / pps + step; t += step) {
    const x = t * pps - scrollLeft;
    ctx.fillStyle = dark ? "#3f3f46" : "#e4e4e7";
    ctx.fillRect(x, RULER_H - 6, 1, 6);
    ctx.fillStyle = dark ? "#71717a" : "#a1a1aa";
    ctx.fillText(formatTime(t), x + 4, 3);
  }
  ctx.strokeStyle = dark ? "#27272a" : "#f0f0f2";
  ctx.beginPath();
  ctx.moveTo(0, RULER_H - 0.5);
  ctx.lineTo(width, RULER_H - 0.5);
  ctx.stroke();

  // Wordbar lane background
  ctx.fillStyle = dark ? "#27272a" : "#f4f4f5";
  ctx.fillRect(0, RULER_H, width, WORDBAR_H);
  ctx.strokeStyle = dark ? "#3f3f46" : "#ececef";
  ctx.beginPath();
  ctx.moveTo(0, RULER_H + WORDBAR_H - 0.5);
  ctx.lineTo(width, RULER_H + WORDBAR_H - 0.5);
  ctx.stroke();

  if (duration === 0) return;

  // Clip selection / hover washes on waveform
  for (const clip of clips) {
    const x0 = clip.start * pps - scrollLeft;
    const x1 = clip.end * pps - scrollLeft;
    if (x1 < 0 || x0 > width) continue;
    const selected = clip.index === selectedClipIndex;
    const hovered = clip.index === hoveredClipIndex && !selected;
    if (selected) {
      ctx.fillStyle = dark ? "rgba(99, 102, 241, 0.20)" : "rgba(99, 102, 241, 0.10)";
      // Match the selection ring box (vertically inset, rounded).
      roundRectPath(
        ctx,
        x0,
        trackTop + SELECTION_INSET,
        x1 - x0,
        trackH - SELECTION_INSET * 2,
        SELECTION_RADIUS
      );
      ctx.fill();
    } else if (hovered) {
      ctx.fillStyle = dark ? "rgba(99, 102, 241, 0.10)" : "rgba(99, 102, 241, 0.05)";
      ctx.fillRect(x0, trackTop, x1 - x0, trackH);
    }
  }

  // Cut range backgrounds (selected / hovered wash stronger)
  cuts.forEach((cut, cutIndex) => {
    const x0 = cut.start * pps - scrollLeft;
    const x1 = cut.end * pps - scrollLeft;
    if (x1 < 0 || x0 > width) return;
    const selected = cutIndex === selectedCutIndex;
    const hovered = cutIndex === hoveredCutIndex && !selected;
    // Selected fills share the ring's box so the hatch can't spill past the radius.
    const fillX = x0;
    const fillY = selected ? trackTop + SELECTION_INSET : trackTop;
    const fillW = x1 - x0;
    const fillH = selected ? trackH - SELECTION_INSET * 2 : trackH;
    ctx.fillStyle = selected
      ? dark
        ? "rgba(185, 28, 28, 0.62)"
        : "rgba(254, 202, 202, 0.95)"
      : hovered
        ? dark
          ? "rgba(153, 27, 27, 0.55)"
          : "rgba(254, 226, 226, 0.9)"
        : dark
          ? "rgba(127, 29, 29, 0.45)"
          : "rgba(254, 226, 226, 0.78)";
    if (selected) {
      roundRectPath(ctx, fillX, fillY, fillW, fillH, SELECTION_RADIUS);
      ctx.fill();
    } else {
      ctx.fillRect(fillX, fillY, fillW, fillH);
    }
    // subtle hatch — clipped to the same (rounded) shape as the fill
    ctx.save();
    if (selected) {
      roundRectPath(ctx, fillX, fillY, fillW, fillH, SELECTION_RADIUS);
    } else {
      ctx.beginPath();
      ctx.rect(fillX, fillY, fillW, fillH);
    }
    ctx.clip();
    ctx.strokeStyle = selected
      ? dark
        ? "rgba(252, 165, 165, 0.55)"
        : "rgba(248, 113, 113, 0.65)"
      : dark
        ? "rgba(248, 113, 113, 0.35)"
        : "rgba(252, 165, 165, 0.45)";
    ctx.lineWidth = 1;
    for (let x = fillX - fillH; x < fillX + fillW + fillH; x += 6) {
      ctx.beginPath();
      ctx.moveTo(x, fillY);
      ctx.lineTo(x + fillH, fillY + fillH);
      ctx.stroke();
    }
    ctx.restore();
  });

  // Waveform. Drawn from the precomputed min/max envelope rather than the
  // decoded PCM — see lib/waveform.ts. peakBetween already clamps the
  // overshoot hot sources produce, so the bar cannot spill into the wordbar.
  if (!waveform) return;
  const samplesPerPx = VAD_SAMPLE_RATE / pps;
  for (let x = 0; x < width; x++) {
    const t = (scrollLeft + x) / pps;
    if (t > duration) break;
    const i0 = Math.floor(t * VAD_SAMPLE_RATE);
    const peak = peakBetween(waveform, i0, Math.floor(i0 + samplesPerPx) + 1);
    const inCut = cuts.some((c) => t >= c.start && t < c.end);
    ctx.fillStyle = inCut ? "#fca5a5" : "#818cf8";
    const h = Math.max(1, peak * trackH * WAVE_LANE_FILL);
    ctx.fillRect(x, midY - h / 2, 1, h);
  }
}
