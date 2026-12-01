/**
 * View logic for the project library on the home screen: search, sorting,
 * size formatting and the remembered view options. Kept free of React and
 * IndexedDB so it can be tested on its own.
 */

import type { ProjectMeta, StorageUsage } from "./projects";

export type ProjectSort = "edited" | "created" | "name";
export type ProjectView = "grid" | "list";

export const PROJECT_SORTS: readonly ProjectSort[] = ["edited", "created", "name"];

const VIEW_STORAGE_KEY = "rescript.projects-view";
const SORT_STORAGE_KEY = "rescript.projects-sort";

export function isProjectSort(value: unknown): value is ProjectSort {
  return value === "edited" || value === "created" || value === "name";
}

export function isProjectView(value: unknown): value is ProjectView {
  return value === "grid" || value === "list";
}

/** Lowercased, accent-folded text for matching ("Café" finds "cafe"). */
function fold(text: string, locale: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase(locale);
}

/**
 * Projects whose name contains every word of `query` (case- and
 * accent-insensitive), in their original order. A blank query matches all.
 */
export function filterProjects<T extends Pick<ProjectMeta, "name">>(
  projects: readonly T[],
  query: string,
  locale: string
): T[] {
  const terms = fold(query, locale).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...projects];
  return projects.filter((p) => {
    const name = fold(p.name, locale);
    return terms.every((term) => name.includes(term));
  });
}

/**
 * A sorted copy: most recently edited / created first, or by name (natural
 * order, so "Take 2" comes before "Take 10"). Ties fall back to last edited.
 */
export function sortProjects<
  T extends Pick<ProjectMeta, "name" | "updatedAt" | "createdAt">,
>(projects: readonly T[], sort: ProjectSort, locale: string): T[] {
  const byEdited = (a: T, b: T) => b.updatedAt - a.updatedAt;
  const sorted = [...projects];
  if (sort === "created") {
    sorted.sort((a, b) => b.createdAt - a.createdAt || byEdited(a, b));
  } else if (sort === "name") {
    const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    sorted.sort((a, b) => collator.compare(a.name, b.name) || byEdited(a, b));
  } else {
    sorted.sort(byEdited);
  }
  return sorted;
}

const BYTE_UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte", "petabyte"] as const;

/** "512 kB", "1.4 GB", … in decimal units, localized. */
export function formatBytes(bytes: number, locale: string): string {
  let value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  let unit = 0;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  // One decimal while it still says something ("1.4 GB"), none above ten.
  const digits = unit > 0 && value < 10 ? 1 : 0;
  // Rounding can carry into the next unit (999.6 kB → "1,000 kB"); step up.
  if (Number(value.toFixed(digits)) >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: BYTE_UNITS[unit],
    unitDisplay: "short",
    maximumFractionDigits: unit > 0 && value < 10 ? 1 : 0,
  }).format(value);
}

/** Share of the storage quota past which the library warns that it's nearly full. */
export const STORAGE_WARNING_RATIO = 0.9;

/**
 * Whether this origin has used enough of its storage quota that saves may
 * start failing (each project keeps a copy of its media, so they add up).
 */
export function isStorageNearlyFull(
  { usage, quota }: StorageUsage,
  ratio = STORAGE_WARNING_RATIO
): boolean {
  return Number.isFinite(usage) && Number.isFinite(quota) && quota > 0 && usage >= quota * ratio;
}

/**
 * Bar heights (0–1) for an audio project's placeholder: a made-up,
 * speech-like waveform that is stable per seed, so each card keeps its look.
 */
export function placeholderWaveform(seed: string, count: number): number[] {
  // FNV-1a hash of the seed drives a xorshift32 generator.
  let state = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    state ^= seed.charCodeAt(i);
    state = Math.imul(state, 0x01000193);
  }
  state |= 0;
  if (state === 0) state = 1;
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };

  const bars: number[] = [];
  let level = random();
  for (let i = 0; i < count; i++) {
    // Each bar leans on the last (syllables, not noise) and the ends taper.
    level = level * 0.5 + random() * 0.5;
    const taper = Math.sin(((i + 0.5) / count) * Math.PI);
    const height = (0.2 + level * 0.8) * (0.35 + 0.65 * taper);
    bars.push(Math.min(1, Math.max(0.12, height)));
  }
  return bars;
}

/**
 * A file name split before its extension, so a long name can be truncated
 * while ".mp4" stays visible. Names without one come back whole.
 */
export function splitExtension(name: string): { base: string; ext: string } {
  const match = /^(.+?)(\.[A-Za-z0-9]{1,5})$/.exec(name);
  return match ? { base: match[1], ext: match[2] } : { base: name, ext: "" };
}

function readPreference(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    // Private mode / disabled storage.
    return null;
  }
}

function writePreference(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private mode / disabled storage: the choice just isn't remembered.
  }
}

export function loadProjectView(): ProjectView {
  const stored = typeof window === "undefined" ? null : readPreference(VIEW_STORAGE_KEY);
  return isProjectView(stored) ? stored : "grid";
}

export function saveProjectView(view: ProjectView): void {
  if (typeof window !== "undefined") writePreference(VIEW_STORAGE_KEY, view);
}

export function loadProjectSort(): ProjectSort {
  const stored = typeof window === "undefined" ? null : readPreference(SORT_STORAGE_KEY);
  return isProjectSort(stored) ? stored : "edited";
}

export function saveProjectSort(sort: ProjectSort): void {
  if (typeof window !== "undefined") writePreference(SORT_STORAGE_KEY, sort);
}
