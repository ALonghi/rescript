"use client";

import { useEffect, type RefObject } from "react";
import { useEditorStore } from "@/lib/store";
import {
  pausesPlayRoomTone,
  selectCleanupRequest,
  selectFillCurves,
  selectRenderedCleanup,
} from "@/lib/audio/cleanupDerived";
import type { CleanupRequest } from "@/lib/audio/cleanupGraph";
import { resumePreviewAudio } from "@/lib/audio/previewGain";
import {
  prepareCleanupPreview,
  setPreviewCleanupTrack,
  setPreviewCleanupWindow,
  setPreviewRoomTone,
  type RenderedSpan,
} from "@/lib/audio/previewCleanup";
import { cleanupSettingsKey, readCachedTrack, writeCachedTrack } from "@/lib/audio/previewCache";
import { previewWindow } from "@/lib/audio/previewWindow";
import { renderCleanedTrack, renderRoomToneCycle } from "@/lib/audio/previewRender";
import { reportError } from "@/lib/sentry";

/** Settle time after a settings change before rendering (a slider drag is many changes). */
const DEBOUNCE_MS = 450;

type Job = { key: string; request: CleanupRequest; sample?: { start: number; end: number } };

/** What the settings call for: the clean-up track and the room-tone cycle (mutes or pauses to fill), each null for none. */
function wanted(s: ReturnType<typeof useEditorStore.getState>): { track: Job | null; room: Job | null } {
  if (!s.videoFile || !s.hasAudio) return { track: null, room: null };
  const rendered = selectRenderedCleanup(s);
  const track = rendered ? { key: JSON.stringify(rendered), request: rendered } : null;
  const request = selectCleanupRequest(s);
  const room =
    request?.sample && (selectFillCurves(s).roomTone || pausesPlayRoomTone(s))
      ? { key: JSON.stringify(request), request, sample: request.sample }
      : null;
  return { track, room };
}

/**
 * Keep the preview's clean-up renders (lib/audio/previewRender.ts) in step
 * with the settings and hand them to the playback graph
 * (lib/audio/previewCleanup.ts). On a change, in order:
 *
 * 0. the whole recording from the disk cache (lib/audio/previewCache.ts),
 *    if it was rendered for these settings before — reopening a project;
 * 1. a window around the playhead (lib/audio/previewWindow.ts), heard a
 *    second or two later;
 * 2. the room-tone cycle, if mutes need it;
 * 3. the whole recording, which then replaces the window, and is kept on
 *    disk and played from there.
 *
 * Each render also measures what the clean-up does to loudness, for the
 * estimate.
 *
 * One render at a time, newest settings winning. Progress goes to the
 * store's `cleanupPreview` for the UI.
 */
export function useCleanupPreview(mediaRefs: ReadonlyArray<RefObject<HTMLMediaElement | null>>, mediaUrl: string | null) {
  useEffect(() => {
    let disposed = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let track: { key: string; url: string } | null = null;
    let win: (RenderedSpan & { key: string }) | null = null;
    let roomKey: string | null = null;
    let failedKey: string | null = null;
    let windowFailedKey: string | null = null;
    let cacheCheckedKey: string | null = null;
    let earlyChecked: File | null = null;

    const store = useEditorStore.getState;
    const setStatus = (status: "off" | "rendering" | "ready" | "error", progress: number | null = null) =>
      store().setCleanupPreview({ status, progress });
    const setShift = (db: number | null) => store().setCleanupLoudnessShift(db);

    // Load a new render into the graph now, so it's ready when (or while) the media plays.
    const prepare = () => {
      for (const ref of mediaRefs) {
        const el = ref.current;
        if (!el) continue;
        prepareCleanupPreview(el);
        if (!el.paused) resumePreviewAudio();
      }
    };
    const installTrack = (next: { key: string; url: string } | null) => {
      if (track) URL.revokeObjectURL(track.url);
      track = next;
      setPreviewCleanupTrack(next?.url ?? null);
      if (next) prepare();
    };
    const installWindow = (next: (RenderedSpan & { key: string }) | null) => {
      if (win) URL.revokeObjectURL(win.url);
      win = next;
      setPreviewCleanupWindow(next);
      if (next) prepare();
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
          // top of the model's is what kills tabs. What playback has stays, and a
          // reopened project takes its render from the disk cache (by settings:
          // the request waits on the analysis being prepared).
          if (s.status === "preparing" || s.status === "transcribing") {
            const { clarity, denoise, centre } = s.audioSettings.cleanup;
            if (!track && s.videoFile && earlyChecked !== s.videoFile && (clarity.enabled || denoise.enabled || centre)) {
              const file = (earlyChecked = s.videoFile);
              const cached = await readCachedTrack(file, { settings: cleanupSettingsKey(s.audioSettings.cleanup) });
              if (disposed) return;
              if (cached && !track && store().videoFile === file) {
                installTrack({ key: cached.request, url: URL.createObjectURL(cached.file) });
                setShift(cached.loudnessShiftDb);
                continue;
              }
            }
            return;
          }
          const want = s.status === "ready" ? wanted(s) : { track: null, room: null };
          if (!want.track && (track || win)) {
            installTrack(null);
            installWindow(null);
            setShift(null);
          }
          if (!want.room && roomKey) {
            roomKey = null;
            setPreviewRoomTone(null);
          }
          const job =
            want.track && want.track.key !== track?.key && want.track.key !== failedKey ? want.track : null;

          if (job && cacheCheckedKey !== job.key) {
            cacheCheckedKey = job.key;
            const cached = await readCachedTrack(s.videoFile!, { request: job.key });
            if (disposed) return;
            if (cached && wanted(store()).track?.key === job.key) {
              installTrack({ key: job.key, url: URL.createObjectURL(cached.file) });
              installWindow(null);
              setShift(cached.loudnessShiftDb);
            }
            continue;
          }

          const span = job ? previewWindow(s.currentTime, s.duration) : null;
          if (job && span && win?.key !== job.key && windowFailedKey !== job.key) {
            setStatus("rendering", 0);
            try {
              const out = await renderCleanedTrack(s.videoFile!, job.request, s.duration, span, () => {});
              if (disposed) return;
              if (wanted(store()).track?.key !== job.key) continue;
              installWindow({ key: job.key, url: URL.createObjectURL(out.audio), ...span });
              if (out.loudnessShiftDb !== null) setShift(out.loudnessShiftDb);
            } catch (err) {
              if (disposed) return;
              // The whole render still runs; its failure is the one reported.
              windowFailedKey = job.key;
              console.warn("Clean-up preview window failed:", err);
            }
            continue;
          }

          if (want.room && want.room.key !== roomKey) {
            const room = want.room;
            try {
              const wav = await renderRoomToneCycle(s.videoFile!, room.request, room.sample!);
              if (disposed) return;
              roomKey = room.key;
              setPreviewRoomTone(wav);
            } catch (err) {
              if (disposed) return;
              // Mutes then play as plain silence in the preview; the export still renders it.
              roomKey = room.key;
              console.error("Room tone preview render failed:", err);
            }
            continue;
          }

          if (job) {
            setStatus("rendering", 0);
            try {
              const out = await renderCleanedTrack(s.videoFile!, job.request, s.duration, null, (r) => {
                if (!disposed) setStatus("rendering", r);
              });
              if (disposed) return;
              // Settings moved on while rendering: go round again.
              if (wanted(store()).track?.key !== job.key) continue;
              // Played from disk when it can be kept there (and found there next time).
              const keys = { request: job.key, settings: cleanupSettingsKey(s.audioSettings.cleanup) };
              const disk = await writeCachedTrack(s.videoFile!, keys, out.audio, out.loudnessShiftDb);
              if (disposed) return;
              if (wanted(store()).track?.key !== job.key) continue;
              installTrack({ key: job.key, url: URL.createObjectURL(disk ?? out.audio) });
              // The whole recording covers the window now.
              if (win?.key === job.key) installWindow(null);
              if (out.loudnessShiftDb !== null) setShift(out.loudnessShiftDb);
            } catch (err) {
              if (disposed) return;
              failedKey = job.key;
              console.error("Clean-up preview render failed:", err);
              reportError(err, "cleanup-preview");
              installTrack(null);
              installWindow(null);
              setShift(null);
              setStatus("error");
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
        s.volumeRegions !== prev.volumeRegions ||
        s.insertions !== prev.insertions
      ) {
        schedule();
      }
    });
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      installTrack(null);
      installWindow(null);
      setPreviewRoomTone(null);
    };
    // The refs are the preview's own two, fixed for its life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaUrl]);
}
