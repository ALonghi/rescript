"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CAPTION_PRESETS, captionHasBox, type FrameSize } from "@/lib/captionStyle";
import { captionSampleWords } from "@/lib/captionTrack";
import { selectPlacedInsertions, selectRates } from "@/lib/editPlan";
import { useEditorStore } from "@/lib/store";
import { useCutRanges } from "./useCutRanges";

/** Width of the still, in pixels: sharp in a thumbnail on a 2× display. */
const POSTER_WIDTH = 640;
/** The frame captions are laid out for until the video's own is known. */
const LANDSCAPE: FrameSize = { width: 1920, height: 1080 };
const NO_WORDS: string[] = [];

export interface CaptionSnapshot {
  /**
   * The video frame at the playhead as an object URL, or null until one is
   * ready (or when the frame can't be read).
   */
  poster: string | null;
  /** The first words of the caption there (empty without a transcript). */
  sample: string[];
}

async function grabFrame(video: HTMLVideoElement): Promise<Blob | null> {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return null;
  const scale = Math.min(1, POSTER_WIDTH / video.videoWidth);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  try {
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  } catch {
    // A frame the page may not read back (a cross-origin source).
    return null;
  }
}

/**
 * A still of the user's own video where the playhead rests, and the words
 * spoken there, so caption styles can be shown on their footage instead of
 * a stand-in. Taken on becoming `active`, then again whenever the playhead
 * settles (pause, seek) — not on the seeks playback makes over cuts. From
 * the media element showing the edit: the preview hands it from one element
 * to the other at a jump or a pause (hooks/useSequencePlayer.ts), and the
 * other waits seeked to wherever playback goes next.
 */
export function useCaptionSnapshot(active: boolean): CaptionSnapshot {
  const words = useEditorStore((s) => s.words);
  const style = useEditorStore((s) => s.captions.style);
  const cuts = useCutRanges();
  // Grouped as the track groups them: pauses and copies, at their speed.
  const pauses = useEditorStore(selectPlacedInsertions);
  const rates = useEditorStore(selectRates);
  const videoEl = useEditorStore((s) => s.videoEl);
  const [poster, setPoster] = useState<string | null>(null);
  const [time, setTime] = useState(() => useEditorStore.getState().currentTime);
  const [frame, setFrame] = useState<FrameSize>(LANDSCAPE);
  /** The element a still was last taken from while active (null: not active). */
  const stillFrom = useRef<HTMLMediaElement | null>(null);

  useEffect(() => {
    if (!active) {
      stillFrom.current = null;
      return;
    }
    const video = videoEl;
    if (!(video instanceof HTMLVideoElement)) return;
    let live = true;
    const take = async () => {
      setTime(video.currentTime);
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setFrame((f) =>
          f.width === video.videoWidth && f.height === video.videoHeight
            ? f
            : { width: video.videoWidth, height: video.videoHeight }
        );
      }
      const blob = await grabFrame(video);
      if (live && blob) setPoster(URL.createObjectURL(blob));
    };
    // Playback seeks too (it skips over cuts): only a resting playhead counts.
    const settle = () => {
      if (video.paused) void take();
    };
    // On becoming active, a still at once; handed to the other element, one if it rests there (holding a pause).
    if (stillFrom.current === null) void take();
    else settle();
    stillFrom.current = video;
    const events = ["seeked", "pause", "loadeddata"] as const;
    for (const type of events) video.addEventListener(type, settle);
    return () => {
      live = false;
      for (const type of events) video.removeEventListener(type, settle);
    };
  }, [active, videoEl]);

  // Each still is let go once the next one has replaced it (or on unmount).
  useEffect(() => {
    if (!poster) return;
    return () => URL.revokeObjectURL(poster);
  }, [poster]);

  // Only while showing (the caption panel stays mounted when closed), and
  // only on what decides how words group into captions: a colour, shadow or
  // opacity change doesn't regroup them.
  const { font, size, lines, outlineWidth, uppercase } = style;
  const boxed = captionHasBox(style);
  const sample = useMemo(() => {
    if (!active) return NO_WORDS;
    const layout = {
      ...CAPTION_PRESETS.classic,
      font,
      size,
      lines,
      outlineWidth,
      uppercase,
      boxOpacity: boxed ? 1 : 0,
    };
    return captionSampleWords(words, cuts, layout, frame, time, { pauses, rates });
  }, [active, words, cuts, pauses, rates, font, size, lines, outlineWidth, uppercase, boxed, frame, time]);
  return { poster, sample };
}
