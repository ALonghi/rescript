import { useEditorStore, type RetakePreview } from "@/lib/store";

/** Focus a suggestion from any surface (panel, keys, transcript, timeline). */
export function focusRetake(id: string, options?: { seek?: boolean }): void {
  useEditorStore.getState().setActiveRetake(id, options);
}

/** Audition a suggestion; the control that started an audition also stops it. */
export function toggleRetakePreview(id: string, mode: RetakePreview["mode"]): void {
  const s = useEditorStore.getState();
  const playing = s.retakePreview;
  if (playing && playing.id === id && playing.mode === mode) s.stopRetakePreview();
  else s.previewRetake(id, mode);
}
