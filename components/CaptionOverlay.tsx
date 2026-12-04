"use client";

import { useMemo } from "react";
import { useCutRanges } from "@/hooks/useCutRanges";
import { useCaptionPanel } from "@/hooks/useCaptionPanel";
import { captionEventAt, captionEventNear, captionEvents } from "@/lib/captionAss";
import type { FrameSize } from "@/lib/captionStyle";
import { buildCaptionTrack } from "@/lib/captionTrack";
import { selectPlacedInsertions, selectRates } from "@/lib/editPlan";
import { selectFrameEdited } from "@/lib/pauseFrames";
import { useEditorStore } from "@/lib/store";
import CaptionPicture from "./captions/CaptionPicture";

/**
 * Burned-in captions drawn live over the preview, from the same track and
 * events the export renders with libass (`lib/captionAss.ts`), and laid out
 * with the same metrics: font size, line pitch, outline, box, margins.
 *
 * Sits over the video's own box (not the letterbox around it) as a size
 * container, so one source-frame pixel is `100 / frame.width` cqw and every
 * length scales with the player without measuring it.
 */
export default function CaptionOverlay({ frame }: { frame: FrameSize }) {
  const settings = useEditorStore((s) => s.captions);
  const words = useEditorStore((s) => s.words);
  const cuts = useCutRanges();
  const pauses = useEditorStore(selectPlacedInsertions);
  const rates = useEditorStore(selectRates);
  // While a style is being tuned, a paused playhead between captions still
  // shows the nearest one, so there's always something to judge it by.
  const tuning = useCaptionPanel((s) => s.open);
  const { style } = settings;

  // Cues run on the edited timeline (a copy of a section is captioned again where it plays).
  const track = useMemo(
    () => (settings.enabled ? buildCaptionTrack(words, cuts, style, frame, pauses, rates) : null),
    [settings.enabled, words, cuts, style, frame, pauses, rates]
  );
  const events = useMemo(() => (track ? captionEvents(track, style) : []), [track, style]);
  // Only re-render when the picture changes, not on every playback tick.
  const event = useEditorStore((s) => {
    const at = selectFrameEdited(s);
    return tuning && !s.playing ? captionEventNear(events, at) : captionEventAt(events, at);
  });

  if (!track) return null;
  // Turning captions on fades the layer in (a UI change, not part of the
  // picture); cues themselves cut in and out exactly as the export burns them.
  return (
    <div
      aria-hidden
      data-caption-overlay
      className="pointer-events-none absolute inset-0 overflow-hidden select-none transition-opacity duration-200 ease-out [container-type:size] starting:opacity-0"
    >
      {event && <CaptionPicture track={track} style={style} event={event} />}
    </div>
  );
}
