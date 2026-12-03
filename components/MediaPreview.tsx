"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useEditorStore, type RetakePreview } from "@/lib/store";
import { cutRangeAt, PLAYHEAD_EPSILON_S } from "@/lib/edits";
import { useCutRanges } from "@/hooks/useCutRanges";
import { usePreviewAudio } from "@/hooks/usePreviewAudio";
import { useCleanupPreview } from "@/hooks/useCleanupPreview";
import { usePausePlayback } from "@/hooks/usePausePlayback";
import { PlaybackRateHud } from "./PlaybackSpeedControl";
import CaptionOverlay from "./CaptionOverlay";
import type { FrameSize } from "@/lib/captionStyle";

/**
 * Owns the <video>/<audio> element and the playback loop: it holds the media
 * through the pauses the edit adds and skips the cuts.
 * In video mode this is the visual preview; in audio mode it mounts a hidden
 * <audio> so playback still works when the preview panel is omitted.
 */
export default function MediaPreview() {
  const mediaUrl = useEditorStore((s) => s.mediaUrl);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const setVideoEl = useEditorStore((s) => s.setVideoEl);
  const setDuration = useEditorStore((s) => s.setDuration);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const cuts = useCutRanges();

  const mediaRef = useRef<HTMLMediaElement | null>(null);
  // Leveling, selection volume and mutes, applied as the export applies them.
  usePreviewAudio(mediaRef, mediaUrl);
  useCleanupPreview(mediaRef, mediaUrl);
  const isAudio = mediaKind === "audio";
  /** The video's frame size, once known: the caption overlay's coordinate space. */
  const [frame, setFrame] = useState<FrameSize | null>(null);
  const cutsRef = useRef(cuts);
  useEffect(() => {
    cutsRef.current = cuts;
  }, [cuts]);
  const pauseTick = usePausePlayback();
  const pauseTickRef = useRef(pauseTick);
  useEffect(() => {
    pauseTickRef.current = pauseTick;
  }, [pauseTick]);

  const refCb = useCallback(
    (el: HTMLMediaElement | null) => {
      mediaRef.current = el;
      setVideoEl(el);
    },
    [setVideoEl]
  );

  // Playback loop: mirror time into the store, hold the media through
  // pauses and skip over cut ranges.
  useEffect(() => {
    let raf = 0;
    /** The retake preview that has been seen playing (vs. still starting). */
    let previewPlaying: RetakePreview | null = null;
    const tick = (now: number) => {
      const media = mediaRef.current;
      if (media && pauseTickRef.current(media, now)) {
        raf = requestAnimationFrame(tick);
        return;
      }
      if (media) {
        let t = media.currentTime;
        const preview = useEditorStore.getState().retakePreview;
        if (preview) {
          if (!media.paused) {
            previewPlaying = preview;
            const skip = preview.skip.find((r) => t >= r.start && t < r.end);
            if (skip) {
              media.currentTime = skip.end + PLAYHEAD_EPSILON_S;
              t = media.currentTime;
            }
            if (t >= preview.end) {
              media.pause();
              useEditorStore.getState().stopRetakePreview();
            }
          } else if (previewPlaying === preview) {
            // Paused from elsewhere (or the media ended): the audition is over.
            useEditorStore.getState().stopRetakePreview();
          }
        }
        if (!media.paused) {
          const cut = cutRangeAt(t, cutsRef.current);
          if (cut) {
            const target = cut.end + PLAYHEAD_EPSILON_S;
            if (target >= media.duration - 0.05) {
              media.pause();
              media.currentTime = cut.start;
              t = cut.start;
            } else {
              media.currentTime = target;
              t = target;
            }
          }
        }
        const prev = useEditorStore.getState().currentTime;
        if (Math.abs(prev - t) > 0.005) setCurrentTime(t);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [setCurrentTime]);

  const togglePlay = useCallback(() => {
    useEditorStore.getState().togglePlayback();
  }, []);

  if (!mediaUrl) return null;

  if (isAudio) {
    return (
      <audio
        ref={refCb}
        src={mediaUrl}
        preload="metadata"
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        className="hidden"
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-zinc-50/70 p-3 sm:p-4 dark:bg-zinc-950/70">
      {/* A size container, so the video can be capped by this box (cq units)
          from inside the frame below, which shrink-wraps the picture: overlays
          then sit on the video itself, not on the letterbox around it. */}
      <div className="flex min-h-0 flex-1 items-center justify-center [container-type:size]">
        {/* data-playback: pressing the video (play / pause) leaves the caption
            panel open, so captions can be watched while they're tuned. */}
        <div className="relative" data-playback>
          <video
            ref={refCb}
            src={mediaUrl}
            playsInline
            onClick={togglePlay}
            onLoadedMetadata={(e) => {
              const video = e.currentTarget;
              setDuration(video.duration);
              setFrame(
                video.videoWidth > 0 && video.videoHeight > 0
                  ? { width: video.videoWidth, height: video.videoHeight }
                  : null
              );
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            className="block max-h-[100cqh] max-w-[100cqw] cursor-pointer rounded-sm bg-black shadow-lg shadow-zinc-900/10 dark:shadow-black/40"
          />
          {frame && <CaptionOverlay frame={frame} />}
          <PlaybackRateHud />
        </div>
      </div>
    </div>
  );
}
