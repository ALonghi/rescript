"use client";

import { useEffect, type RefObject } from "react";
import { useEditorStore } from "@/lib/store";
import { selectCleanupRequest, selectFillCurves, selectRenderedCleanup } from "@/lib/audio/cleanupDerived";
import type { CleanupRequest } from "@/lib/audio/cleanupGraph";
import { resumePreviewAudio } from "@/lib/audio/previewGain";
import { prepareCleanupPreview, setPreviewCleanupTrack, setPreviewRoomTone } from "@/lib/audio/previewCleanup";
import { renderCleanedTrack, renderRoomToneCycle } from "@/lib/audio/previewRender";
import { reportError } from "@/lib/sentry";

/** Settle time after a settings change before rendering (a slider drag is many changes). */
const DEBOUNCE_MS = 450;

type Job = { key: string; request: CleanupRequest; sample?: { start: number; end: number } };

/** What the settings call for: the clean-up track and the room-tone cycle, each null for none. */
function wanted(s: ReturnType<typeof useEditorStore.getState>): { track: Job | null; room: Job | null } {
  if (!s.videoFile || !s.hasAudio) return { track: null, room: null };
  const rendered = selectRenderedCleanup(s);
  const track = rendered ? { key: JSON.stringify(rendered), request: rendered } : null;
  const request = selectCleanupRequest(s);
  const room =
    request?.sample && selectFillCurves(s).roomTone
      ? { key: JSON.stringify(request), request, sample: request.sample }
      : null;
  return { track, room };
}

/**
 * Keep the preview's clean-up renders (lib/audio/previewRender.ts) in step
 * with the settings: render the clean-up track and the room-tone cycle when
 * they change, one render at a time, newest settings winning, and hand them
 * to the playback graph (lib/audio/previewCleanup.ts). Progress goes to the
 * store's `cleanupPreview` for the UI.
 */
export function useCleanupPreview(mediaRef: RefObject<HTMLMediaElement | null>, mediaUrl: string | null) {
  useEffect(() => {
    let disposed = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let track: { key: string; url: string } | null = null;
    let roomKey: string | null = null;
    let failedKey: string | null = null;

    const store = useEditorStore.getState;
    const setStatus = (status: "off" | "rendering" | "ready" | "error", progress: number | null = null) =>
      store().setCleanupPreview({ status, progress });

    const installTrack = (next: { key: string; url: string } | null) => {
      if (track) URL.revokeObjectURL(track.url);
      track = next;
      setPreviewCleanupTrack(next?.url ?? null);
      // Load the render into the graph now, so it's ready when (or while) the media plays.
      const el = mediaRef.current;
      if (next && el) {
        prepareCleanupPreview(el);
        if (!el.paused) resumePreviewAudio();
      }
    };

    const pump = async () => {
      if (busy || disposed) return;
      busy = true;
      try {
        for (;;) {
          if (disposed) return;
          const s = store();
          // An export keeps the renders playback has, and starts none of its own
          // on the shared engine; this runs again once it's done.
          if (s.status === "exporting") return;
          // Not while preparing or transcribing either: the render's ffmpeg heap on
          // top of the model's is what kills tabs.
          const want = s.status === "ready" ? wanted(s) : { track: null, room: null };
          if (!want.track && track) installTrack(null);
          if (!want.room && roomKey) {
            roomKey = null;
            setPreviewRoomTone(null);
          }
          if (want.track && want.track.key !== track?.key && want.track.key !== failedKey) {
            const job = want.track;
            setStatus("rendering", 0);
            try {
              const blob = await renderCleanedTrack(s.videoFile!, job.request, s.duration, (r) => {
                if (!disposed) setStatus("rendering", r);
              });
              if (disposed) return;
              // Settings moved on while rendering: go round again.
              if (wanted(store()).track?.key !== job.key) continue;
              installTrack({ key: job.key, url: URL.createObjectURL(blob) });
            } catch (err) {
              if (disposed) return;
              failedKey = job.key;
              console.error("Clean-up preview render failed:", err);
              reportError(err, "cleanup-preview");
              installTrack(null);
              setStatus("error");
              continue;
            }
            continue;
          }
          if (want.room && want.room.key !== roomKey) {
            const job = want.room;
            try {
              const wav = await renderRoomToneCycle(s.videoFile!, job.request, job.sample!);
              if (disposed) return;
              roomKey = job.key;
              setPreviewRoomTone(wav);
            } catch (err) {
              if (disposed) return;
              // Mutes then play as plain silence in the preview; the export still renders it.
              roomKey = job.key;
              console.error("Room tone preview render failed:", err);
            }
            continue;
          }
          setStatus(want.track ? (want.track.key === failedKey ? "error" : "ready") : "off");
          return;
        }
      } finally {
        busy = false;
      }
    };

    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void pump(), DEBOUNCE_MS);
    };
    schedule();
    const unsubscribe = useEditorStore.subscribe((s, prev) => {
      if (
        s.status !== prev.status ||
        s.audioSettings !== prev.audioSettings ||
        s.channelStats !== prev.channelStats ||
        s.audioAnalysis !== prev.audioAnalysis ||
        s.words !== prev.words ||
        s.volumeRegions !== prev.volumeRegions
      ) {
        schedule();
      }
    });
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      installTrack(null);
      setPreviewRoomTone(null);
    };
  }, [mediaRef, mediaUrl]);
}
