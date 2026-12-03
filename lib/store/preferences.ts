/**
 * Preferences kept in localStorage rather than in a project — the
 * transcription model, transcript language and playback speed — applied to
 * the store after mount, so the server-rendered page and the first client
 * render agree.
 */
import { useEditorStore } from "@/lib/store";
import { loadModelPreference } from "../models";
import { loadTranscriptLanguagePreference } from "../languages";
import { applyPlaybackRate, loadPlaybackRatePreference, sameRate } from "../playbackRate";

/** Apply the stored model preference after mount (avoids SSR/localStorage mismatch). */
export function hydrateModelPreference() {
  const stored = loadModelPreference();
  const current = useEditorStore.getState().source;
  // Don't clobber an in-progress import selection.
  if (current === "import" || stored === current) return;
  useEditorStore.setState({ source: stored });
}

/** Apply the stored playback speed after mount (avoids SSR/localStorage mismatch). */
export function hydratePlaybackRatePreference() {
  const stored = loadPlaybackRatePreference();
  const { playbackRate, videoEl } = useEditorStore.getState();
  if (sameRate(stored, playbackRate)) return;
  if (videoEl) applyPlaybackRate(videoEl, stored);
  useEditorStore.setState({ playbackRate: stored });
}

/** Apply the stored transcript language after mount (avoids SSR/localStorage mismatch). */
export function hydrateTranscriptLanguagePreference() {
  const stored = loadTranscriptLanguagePreference();
  if (stored !== useEditorStore.getState().transcriptLanguage) {
    useEditorStore.setState({ transcriptLanguage: stored });
  }
}
