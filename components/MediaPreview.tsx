"use client";

import { useCallback, useRef, useState } from "react";
import { useEditorStore } from "@/lib/store";
import { usePreviewAudio } from "@/hooks/usePreviewAudio";
import { useCleanupPreview } from "@/hooks/useCleanupPreview";
import { useSequencePlayer } from "@/hooks/useSequencePlayer";
import { PlaybackRateHud } from "./PlaybackSpeedControl";
import CaptionOverlay from "./CaptionOverlay";
import type { FrameSize } from "@/lib/captionStyle";

/**
 * Owns the media elements and plays the edit through them
 * (hooks/useSequencePlayer.ts): two of them, so a jump in the recording — a
 * copy, a moved section, a cut — is played by the one already waiting there,
 * its picture up a few vsyncs early so nothing past the end shows.
 * In video mode this is the visual preview, the two videos stacked; in audio
 * mode two hidden <audio> elements keep playback working when the preview
 * panel is omitted.
 */
export default function MediaPreview() {
  const mediaUrl = useEditorStore((s) => s.mediaUrl);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const setDuration = useEditorStore((s) => s.setDuration);
  const player = useSequencePlayer();

  const first = useRef<HTMLMediaElement | null>(null);
  const second = useRef<HTMLMediaElement | null>(null);
  // Leveling, selection volume and mutes, applied as the export applies them,
  // on both, on the player's clock (it keeps time in a hidden tab too).
  usePreviewAudio(first, mediaUrl, player.onTick);
  usePreviewAudio(second, mediaUrl, player.onTick);
  useCleanupPreview([first, second], mediaUrl);
  const isAudio = mediaKind === "audio";
  /** The video's frame size, once known: the caption overlay's coordinate space. */
  const [frame, setFrame] = useState<FrameSize | null>(null);

  const { attach, bridge, still } = player;
  const attachBridge = useCallback((canvas: HTMLCanvasElement | null) => bridge(canvas), [bridge]);
  const attachStill = useCallback((canvas: HTMLCanvasElement | null) => still(canvas), [still]);
  const attachFirst = useCallback(
    (el: HTMLMediaElement | null) => {
      first.current = el;
      attach(0)(el);
    },
    [attach]
  );
  const attachSecond = useCallback(
    (el: HTMLMediaElement | null) => {
      second.current = el;
      attach(1)(el);
    },
    [attach]
  );

  const togglePlay = useCallback(() => {
    useEditorStore.getState().togglePlayback();
  }, []);

  if (!mediaUrl) return null;

  if (isAudio) {
    return (
      <>
        <audio
          ref={attachFirst}
          src={mediaUrl}
          preload="metadata"
          onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
          {...player.events}
          className="hidden"
        />
        <audio ref={attachSecond} src={mediaUrl} preload="auto" {...player.events} className="hidden" />
      </>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-zinc-50/70 p-3 sm:p-4 dark:bg-zinc-950/70">
      {/* A size container, so the video can be capped by this box (cq units)
          from inside the frame below, which shrink-wraps the picture: overlays
          then sit on the video itself, not on the letterbox around it. */}
      <div className="flex min-h-0 flex-1 items-center justify-center [container-type:size]">
        {/* data-playback: pressing the video (play / pause) leaves the caption
            panel open, so captions can be watched while they're tuned. The
            frame's shadow is here, not on a video: either one's picture can
            be the one off screen (transparent), and the shadow stays. */}
        <div className="relative rounded-sm shadow-lg shadow-zinc-900/10 dark:shadow-black/40" data-playback>
          <video
            ref={attachFirst}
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
            {...player.events}
            className="block max-h-[100cqh] max-w-[100cqw] cursor-pointer rounded-sm bg-black"
          />
          {/* The standby: the same picture, waiting on the next jump (transparent while the other's is on screen). */}
          <video
            ref={attachSecond}
            src={mediaUrl}
            playsInline
            preload="auto"
            onClick={togglePlay}
            {...player.events}
            className="absolute inset-0 block h-full w-full cursor-pointer rounded-sm bg-black"
          />
          {/* The bridge: a still of a cut's first frame over both, where the standby's own isn't the export's. */}
          <canvas
            ref={attachBridge}
            aria-hidden
            className="pointer-events-none absolute inset-0 block h-full w-full rounded-sm"
          />
          {/* The stopped picture, held over a start that would first show another frame (lib/stoppedStill.ts). */}
          <canvas
            ref={attachStill}
            aria-hidden
            className="pointer-events-none absolute inset-0 block h-full w-full rounded-sm"
          />
          {frame && <CaptionOverlay frame={frame} />}
          <PlaybackRateHud />
        </div>
      </div>
    </div>
  );
}
