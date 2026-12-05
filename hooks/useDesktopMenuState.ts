"use client";

import { useEffect } from "react";
import { pageMenuState } from "@/components/desktopMenuState";
import { useI18n } from "@/components/I18nProvider";
import { behindModal } from "@/lib/editMenu";
import { onModalsChange } from "@/lib/modalStack";
import { useEditorStore } from "@/lib/store";
import type { PageMenuState } from "@/types/rescript-desktop";

/** How long the editor changing on its own (the playhead while it plays) goes between updates, at most. */
const SETTLE_MS = 120;

/**
 * Keep the desktop menus in step with this page: what they need of it
 * (components/desktopMenuState.ts) goes to the shell whenever it changes,
 * and only then, as each update redraws the menu bar.
 * - Focus arriving somewhere is sent at once: on macOS the Clip menu's
 *   bare-key shortcuts are real only while the editor's body has the keys,
 *   and have to be gone before the first letter typed into a field. Focus
 *   leaving is sent once the page has settled where it went (a move from
 *   one field to another is one update, not two).
 * - The editor changing — an edit, the selection, a modal opening or
 *   closing, the playhead while it plays — is sent once it settles, at most
 *   every SETTLE_MS.
 * The shell forgets a page that navigates, so leaving sends nothing.
 */
export function useDesktopMenuState(): void {
  const { t } = useI18n();
  useEffect(() => {
    const desktop = window.rescriptDesktop;
    if (!desktop?.setMenuState) return;
    const send = desktop.setMenuState;
    let sent = "";
    let timer: ReturnType<typeof setTimeout> | null = null;

    const publish = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const s = useEditorStore.getState();
      let state: PageMenuState;
      try {
        state = pageMenuState(s, { active: document.activeElement, modal: behindModal(s.exportOpen), name: (label) => t(label) });
      } catch (err) {
        console.error("Failed to work out what the menus show.", err);
        return;
      }
      const json = JSON.stringify(state);
      if (json === sent) return;
      sent = json;
      send(state);
    };
    const settle = (delay: number) => {
      if (timer === null) timer = setTimeout(publish, delay);
    };
    const onEditorChange = () => settle(SETTLE_MS);
    const onFocusOut = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(publish, 0);
    };

    const unsubscribeStore = useEditorStore.subscribe(onEditorChange);
    const unsubscribeModals = onModalsChange(onEditorChange);
    document.addEventListener("focusin", publish, true);
    document.addEventListener("focusout", onFocusOut, true);
    publish();
    return () => {
      unsubscribeStore();
      unsubscribeModals();
      document.removeEventListener("focusin", publish, true);
      document.removeEventListener("focusout", onFocusOut, true);
      if (timer !== null) clearTimeout(timer);
    };
  }, [t]);
}
