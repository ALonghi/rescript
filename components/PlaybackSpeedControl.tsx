"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { Gauge, Rabbit, Turtle, type LucideIcon } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import {
  DEFAULT_PLAYBACK_RATE,
  FASTEST_PLAYBACK_RATE,
  formatPlaybackRate,
  formatPlaybackRateNumber,
  PLAYBACK_RATES,
  playbackRateIndex,
  playbackRateLandmark,
  playbackTempo,
  sameRate,
  SLOWEST_PLAYBACK_RATE,
  stepPlaybackRate,
  type PlaybackTempo,
} from "@/lib/playbackRate";
import { UI_LOCALE_META } from "@/lib/i18n";
import { knock, prefersReducedMotion, usePlaybackRateNudge } from "@/hooks/usePlaybackRateNudge";
import Popover, { PopoverContent, PopoverTrigger } from "./Popover";
import { useI18n } from "./I18nProvider";

/** Turtle below normal speed, hare above: readable at a glance, in any language. */
const TEMPO_ICONS: Record<PlaybackTempo, LucideIcon> = {
  slow: Turtle,
  normal: Gauge,
  fast: Rabbit,
};

const LANDMARK_KEYS = {
  slowest: "timeline.speedSlowest",
  normal: "timeline.speedNormal",
  fastest: "timeline.speedFastest",
} as const;

/** How long the preview's speed readout stays up after the last `<` / `>` press. */
const HUD_HOLD_MS = 900;
/** Inner padding of the slider track (`p-0.5`), which the stop maths must skip. */
const TRACK_PAD_PX = 2;

/** Speed formatting in the interface language (decimal comma where it's used). */
function useSpeedText() {
  const { locale, t } = useI18n();
  const lang = UI_LOCALE_META[locale].htmlLang;
  return useCallback(
    (rate: number) => {
      const value = formatPlaybackRate(rate, lang);
      const landmark = playbackRateLandmark(rate);
      const note = landmark ? t(LANDMARK_KEYS[landmark]) : null;
      return {
        /** "0.5×" */
        value,
        /** "0.5" — for the stops on the track. */
        number: formatPlaybackRateNumber(rate, lang),
        /** "Slowest" / "Normal" / "Fastest" at the landmarks, else null. */
        note,
        /** "0.25×, Slowest" — what assistive tech reads out. */
        spoken: note ? t("timeline.speedWithNote", { speed: value, note }) : value,
      };
    },
    [lang, t]
  );
}

/** A soft ring that swells off the trigger: "the speed just changed, here". */
function flash(el: HTMLElement | null) {
  if (!el) return;
  el.animate(
    prefersReducedMotion()
      ? [{ opacity: 0.8 }, { opacity: 0 }]
      : [
          { opacity: 0.9, transform: "scale(1)" },
          { opacity: 0, transform: "scale(1.3)" },
        ],
    { duration: 520, easing: "cubic-bezier(0.23, 1, 0.32, 1)" }
  );
}

/**
 * Preview speed control for the transport bar: a chip showing the current
 * speed — tinted, with a turtle or hare, whenever it isn't 1× — that opens a
 * segmented speed slider. Answers the `<` / `>` shortcuts with a flash (or a
 * knock at either end) and a screen-reader announcement. Exports are never
 * affected, and the panel says so.
 */
export default function PlaybackSpeedControl({ disabled }: { disabled?: boolean }) {
  const { t } = useI18n();
  const speedText = useSpeedText();
  const rate = useEditorStore((s) => s.playbackRate);
  const [open, setOpen] = useState(false);
  const uid = useId();
  const triggerId = `${uid}-trigger`;
  const panelId = `${uid}-panel`;
  const titleId = `${uid}-title`;
  const flashRef = useRef<HTMLSpanElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  // Opened by mouse or touch: focus still moves to the slider (so arrow keys
  // work), but its focus ring waits for a key — browsers can otherwise paint
  // it for a programmatic focus after a tap, which reads as a glitch.
  const [quietFocus, setQuietFocus] = useState(false);
  const pointerOpening = useRef(false);

  const tempo = playbackTempo(rate);
  const TempoIcon = TEMPO_ICONS[tempo];
  const current = speedText(rate);

  // Polite live region for the keyboard shortcuts. A repeat of the same text
  // (pressing on at either end) is blanked for a frame first, so it is still
  // read out instead of being swallowed as "no change".
  const [announcement, setAnnouncement] = useState("");
  const lastAnnouncement = useRef("");
  const announceFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(announceFrame.current), []);

  usePlaybackRateNudge((nudge) => {
    const text = t("timeline.speedCurrent", {
      speed: speedText(useEditorStore.getState().playbackRate).spoken,
    });
    cancelAnimationFrame(announceFrame.current);
    if (text === lastAnnouncement.current) {
      setAnnouncement("");
      announceFrame.current = requestAnimationFrame(() => setAnnouncement(text));
    } else {
      setAnnouncement(text);
    }
    lastAnnouncement.current = text;

    if (nudge.blocked) knock(document.getElementById(triggerId), nudge.direction);
    else flash(flashRef.current);
  });

  // PopoverTrigger owns the button's ref; reach it by id for focus return.
  const focusTrigger = useCallback(() => {
    document.getElementById(triggerId)?.focus();
  }, [triggerId]);

  // Opening puts focus on the slider, so arrow keys work straight away.
  useEffect(() => {
    if (open) sliderRef.current?.focus({ preventScroll: true });
  }, [open]);

  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      // Handled here so focus goes back to the trigger, and so Escape doesn't
      // also clear the transcript selection behind the panel.
      e.stopPropagation();
      setOpen(false);
      focusTrigger();
    } else if (e.key === "Tab") {
      // The panel is portaled to the end of the page; tabbing on would leave
      // the editor. Close and hand focus back to where it came from.
      e.preventDefault();
      setOpen(false);
      focusTrigger();
    }
  };

  return (
    // Pinned to the chip's right edge, which never moves (the chip grows
    // leftward, away from the transport): changing speed in the panel then
    // can't slide the stops out from under the pointer.
    <Popover
      open={open}
      onOpenChange={setOpen}
      placement="top-end"
      flipAlignment={false}
      offsetMain={10}
      backdrop
    >
      <div className="relative z-30 shrink-0">
        <PopoverTrigger>
          <button
            id={triggerId}
            type="button"
            disabled={disabled}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={t("timeline.speedCurrent", { speed: current.spoken })}
            title={t("timeline.speedTitle")}
            onPointerDown={() => {
              pointerOpening.current = true;
            }}
            onClick={() => {
              setQuietFocus(pointerOpening.current);
              pointerOpening.current = false;
              setOpen((v) => !v);
            }}
            onKeyDown={(e) => {
              // A press that left the chip without a click mustn't make the
              // next keyboard open quiet.
              pointerOpening.current = false;
              // The panel opens upward, so ↑ opens it too.
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setQuietFocus(false);
                setOpen(true);
              }
            }}
            className={`relative flex h-7 cursor-pointer items-center gap-1 rounded-lg pl-1.5 pr-2 font-mono text-[11px] font-medium tabular-nums leading-none transition-[background-color,color,box-shadow,scale] duration-150 ease-out select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 active:scale-[0.96] disabled:cursor-not-allowed disabled:bg-transparent disabled:text-zinc-300 disabled:ring-0 disabled:active:scale-100 dark:disabled:text-zinc-600 ${
              tempo === "normal"
                ? open
                  ? "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                : `text-indigo-700 ring-1 ring-inset ring-indigo-600/15 hover:bg-indigo-100 dark:text-indigo-300 dark:ring-indigo-400/20 dark:hover:bg-indigo-400/15 ${
                    open ? "bg-indigo-100 dark:bg-indigo-400/15" : "bg-indigo-50 dark:bg-indigo-400/10"
                  }`
            }`}
          >
            <span
              ref={flashRef}
              aria-hidden
              className="pointer-events-none absolute inset-0 rounded-[inherit] opacity-0 ring-2 ring-indigo-500/60 dark:ring-indigo-400/60"
            />
            <TempoIcon size={13} aria-hidden className="shrink-0" />
            <span>{current.value}</span>
          </button>
        </PopoverTrigger>

        <PopoverContent
          id={panelId}
          role="dialog"
          aria-labelledby={titleId}
          onKeyDown={onPanelKeyDown}
          className="z-40 w-[20rem] max-w-[calc(100vw-1rem)] origin-bottom-right p-3 transition-[opacity,scale] duration-150 ease-out starting:opacity-0 motion-safe:starting:scale-[0.97]"
        >
          <div className="flex items-center gap-2">
            <p
              id={titleId}
              className="min-w-0 truncate text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500"
            >
              {t("timeline.speed")}
            </p>
            {/* Key hints are noise on a touch screen with no keyboard. */}
            <span aria-hidden className="flex shrink-0 gap-0.5 pointer-coarse:hidden">
              <kbd className="rounded bg-zinc-100 px-1 py-px font-sans text-[10px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                &lt;
              </kbd>
              <kbd className="rounded bg-zinc-100 px-1 py-px font-sans text-[10px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                &gt;
              </kbd>
            </span>
            <span
              aria-hidden
              className={`ml-auto shrink-0 font-mono text-[13px] font-semibold tabular-nums leading-none ${
                tempo === "normal"
                  ? "text-zinc-900 dark:text-zinc-100"
                  : "text-indigo-700 dark:text-indigo-300"
              }`}
            >
              {current.value}
            </span>
          </div>

          <SpeedSlider
            rate={rate}
            labelledBy={titleId}
            sliderRef={sliderRef}
            quietFocus={quietFocus}
            onKeyUsed={() => setQuietFocus(false)}
          />

          <p className="mt-3 border-t border-zinc-100 pt-2.5 text-[11px] leading-snug text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
            {t("timeline.speedExportNote")}
          </p>
        </PopoverContent>
      </div>
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </Popover>
  );
}

/**
 * The offered speeds as one segmented track between a turtle and a hare.
 * A single ARIA slider: ←/→ (or ↓/↑) step, Home/End jump to the ends. Click a
 * stop, or press and drag along the track to sweep through speeds while
 * listening; the turtle and hare step one stop at a time. Every change
 * applies immediately — the panel stays open for the next try.
 */
function SpeedSlider({
  rate,
  labelledBy,
  sliderRef,
  quietFocus,
  onKeyUsed,
}: {
  rate: number;
  labelledBy: string;
  sliderRef: RefObject<HTMLDivElement | null>;
  /** Hide the focus ring until a key is pressed (panel opened by pointer). */
  quietFocus: boolean;
  onKeyUsed: () => void;
}) {
  const speedText = useSpeedText();
  const { t } = useI18n();
  const setPlaybackRate = useEditorStore((s) => s.setPlaybackRate);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const stops = PLAYBACK_RATES.length;
  const index = playbackRateIndex(rate);
  const tempo = playbackTempo(rate);
  const atSlowest = sameRate(rate, SLOWEST_PLAYBACK_RATE);
  const atFastest = sameRate(rate, FASTEST_PLAYBACK_RATE);

  const pickAt = (clientX: number) => {
    const track = trackRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    const inner = rect.width - TRACK_PAD_PX * 2;
    if (inner <= 0) return;
    const i = Math.floor(((clientX - rect.left - TRACK_PAD_PX) / inner) * stops);
    setPlaybackRate(PLAYBACK_RATES[Math.min(stops - 1, Math.max(0, i))]);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const step = (e.target as Element).closest<HTMLElement>("[data-step]");
    if (step) {
      setPlaybackRate(stepPlaybackRate(rate, step.dataset.step === "-1" ? -1 : 1));
      return;
    }
    if (!trackRef.current?.contains(e.target as Node)) return;
    dragging.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    pickAt(e.clientX);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (quietFocus) onKeyUsed();
    let next: number;
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = stepPlaybackRate(rate, -1);
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = stepPlaybackRate(rate, 1);
        break;
      case "Home":
        next = SLOWEST_PLAYBACK_RATE;
        break;
      case "End":
        next = FASTEST_PLAYBACK_RATE;
        break;
      default:
        return;
    }
    e.preventDefault();
    setPlaybackRate(next);
  };

  const endDrag = () => {
    dragging.current = false;
  };

  const stepClass = (blocked: boolean) =>
    `flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-[color,background-color,scale] duration-150 ease-out pointer-coarse:h-10 pointer-coarse:w-10 ${
      blocked
        ? "text-zinc-300 dark:text-zinc-600"
        : "cursor-pointer text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 active:scale-90 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
    }`;

  return (
    <div
      ref={sliderRef}
      role="slider"
      tabIndex={0}
      aria-labelledby={labelledBy}
      aria-orientation="horizontal"
      aria-valuemin={SLOWEST_PLAYBACK_RATE}
      aria-valuemax={FASTEST_PLAYBACK_RATE}
      aria-valuenow={rate}
      aria-valuetext={speedText(rate).spoken}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={(e) => {
        if (dragging.current) pickAt(e.clientX);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      className={`-mx-1 mt-2.5 flex touch-none select-none items-center gap-1 rounded-xl p-1 outline-none ${
        quietFocus
          ? ""
          : "focus-visible:ring-2 focus-visible:ring-indigo-500/50 dark:focus-visible:ring-indigo-400/50"
      }`}
    >
      <span data-step="-1" title={t("timeline.speedSlower")} className={stepClass(atSlowest)}>
        <Turtle size={16} aria-hidden />
      </span>

      <div
        ref={trackRef}
        className="relative grid min-w-0 flex-1 cursor-pointer rounded-[10px] bg-zinc-100 p-0.5 dark:bg-zinc-800"
        style={{ gridTemplateColumns: `repeat(${stops}, minmax(0, 1fr))` }}
      >
        <span
          aria-hidden
          className="absolute inset-y-0.5 left-0.5 rounded-lg bg-white shadow-sm shadow-zinc-900/10 ring-1 ring-zinc-900/5 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none dark:bg-zinc-600 dark:shadow-black/30 dark:ring-white/5"
          style={
            {
              width: `calc((100% - ${TRACK_PAD_PX * 2}px) / ${stops})`,
              transform: `translateX(${index * 100}%)`,
            } satisfies CSSProperties
          }
        />
        {PLAYBACK_RATES.map((r, i) => {
          const selected = i === index;
          const normal = sameRate(r, DEFAULT_PLAYBACK_RATE);
          return (
            <span
              key={r}
              className={`relative flex h-7 items-center justify-center text-[11px] tabular-nums leading-none transition-colors duration-150 pointer-coarse:h-9 ${
                selected
                  ? tempo === "normal"
                    ? "font-semibold text-zinc-900 dark:text-zinc-50"
                    : "font-semibold text-indigo-700 dark:text-indigo-200"
                  : normal
                    ? "font-medium text-zinc-800 hover:text-zinc-950 dark:text-zinc-200 dark:hover:text-zinc-50"
                    : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-50"
              }`}
            >
              {speedText(r).number}
            </span>
          );
        })}
      </div>

      <span data-step="1" title={t("timeline.speedFaster")} className={stepClass(atFastest)}>
        <Rabbit size={16} aria-hidden />
      </span>
    </div>
  );
}

/**
 * The preview's answer to a `<` / `>` press: the new speed, top-centre on the
 * video like a player's on-screen display. Shows instantly, lingers briefly
 * after the last press, then fades; a press at either end gets a knock and
 * the "Slowest" / "Fastest" note. Decorative for assistive tech — the speed
 * control announces the change.
 */
export function PlaybackRateHud() {
  const speedText = useSpeedText();
  const rate = useEditorStore((s) => s.playbackRate);
  const hudRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | undefined>(undefined);

  usePlaybackRateNudge((nudge) => {
    const el = hudRef.current;
    if (!el) return;
    el.dataset.shown = "";
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      delete el.dataset.shown;
    }, HUD_HOLD_MS);
    if (nudge.blocked) knock(el, nudge.direction);
  });
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  const TempoIcon = TEMPO_ICONS[playbackTempo(rate)];
  const { value, note } = speedText(rate);

  return (
    <div
      ref={hudRef}
      aria-hidden
      className="pointer-events-none invisible absolute left-1/2 top-2.5 z-10 flex -translate-x-1/2 scale-[0.96] items-center gap-2 rounded-full bg-zinc-950/70 py-1.5 pl-2.5 pr-3 text-white opacity-0 shadow-lg shadow-black/25 ring-1 ring-white/10 backdrop-blur-md transition-[opacity,scale,visibility] duration-300 ease-out data-shown:visible data-shown:scale-100 data-shown:opacity-100 data-shown:duration-100 motion-reduce:scale-100 sm:top-3"
    >
      <TempoIcon size={15} className="shrink-0 text-white/75" />
      <span className="font-mono text-[14px] font-semibold tabular-nums leading-none">{value}</span>
      {note && (
        <span className="whitespace-nowrap text-[12px] font-medium leading-none text-white/60">
          {note}
        </span>
      )}
    </div>
  );
}
