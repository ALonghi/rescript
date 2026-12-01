import type { DesktopMessageKey } from "./en";

export const sv: Record<DesktopMessageKey, string> = {
  file: "Arkiv", openProject: "Öppna projekt…", reopenLast: "Öppna senaste projektet igen",
  recentProjects: "Senaste projekt", noRecent: "Inga senaste projekt", deleteAllProjects: "Radera alla projekt…",
  newWindow: "Nytt fönster", showAllProjects: "Visa alla projekt…",
  importProject: "Importera projekt…",
  exportProject: "Exportera projekt…",
  edit: "Redigera", undo: "Ångra", redo: "Gör om", cut: "Klipp ut", copy: "Kopiera", paste: "Klistra in",
  pasteMatch: "Klistra in och anpassa stil", delete: "Radera", selectAll: "Markera allt", view: "Visa",
  reload: "Läs in igen", forceReload: "Tvinga ominläsning", devTools: "Visa eller dölj utvecklarverktyg",
  resetZoom: "Faktisk storlek", zoomIn: "Zooma in", zoomOut: "Zooma ut", fullscreen: "Växla helskärm",
  window: "Fönster", minimize: "Minimera", zoom: "Zooma", front: "Placera alla överst", close: "Stäng fönster",
  quit: "Avsluta Rescript", about: "Om Rescript", services: "Tjänster", hide: "Dölj Rescript",
  hideOthers: "Dölj övriga", unhide: "Visa alla", restart: "Starta om", later: "Senare",
  updateTitle: "Uppdatering tillgänglig", updateMessage: "Rescript {version} är redo att installeras.",
  updateDetail: "Starta om nu för att installera uppdateringen.",
  quitUnsavedMessage: "Vissa ändringar kunde inte sparas.",
  quitUnsavedDetail: "Om du avslutar nu förloras de senaste ändringarna i projekt som är markerade ”Inte sparat”. Frigör utrymme och försök igen, eller avsluta ändå.",
  quitAnyway: "Avsluta ändå",
  cancel: "Avbryt",
};
