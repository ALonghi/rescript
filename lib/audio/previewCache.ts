/**
 * The preview's whole-recording clean-up renders, kept on disk in the
 * origin's private file system (OPFS), so that:
 *
 * - reopening a project plays the cleaned sound at once, instead of the
 *   unprocessed recording for the seconds the engine takes to load and
 *   render (a new project starts with clean-up off, so a reopened one is
 *   where that would be heard);
 * - playback reads the render from a disk-backed file rather than holding
 *   it in memory (~115 MB per 10 minutes of stereo).
 *
 * One entry per recording, keyed by the media file's name and size: a
 * render depends only on the media and the clean-up request, so two
 * projects of the same file share it. An entry is its WAV plus a small JSON
 * naming the request it was rendered for, and the settings that asked for
 * it; the JSON is written last and read first, so a half-written WAV is
 * never used.
 *
 * The settings let a reopened project find its render before the request
 * is known: the request needs the recording's analysis (its pauses, its
 * channels), which takes a while on a long file, but the same media and the
 * same settings always make the same request. The least recently used
 * entries go once there are more than {@link MAX_ENTRIES} or
 * {@link MAX_BYTES}.
 *
 * Everything here is best-effort: a browser without OPFS writes (Safari's
 * main thread) or a full disk just means no cache, never an error.
 */

const DIR = "cleanup-preview";
const MAX_ENTRIES = 4;
const MAX_BYTES = 2 * 1024 ** 3;

export interface CachedTrack {
  /** The render, backed by the file on disk. */
  file: File;
  /** The request it was rendered for (its key). */
  request: string;
  loudnessShiftDb: number | null;
}

interface Meta {
  request: string;
  settings: string;
  bytes: number;
  loudnessShiftDb: number | null;
  usedAt: number;
}

/** A stable key for the clean-up settings that decide the render (not what fills a mute). */
export function cleanupSettingsKey(settings: { clarity: unknown; denoise: unknown; centre: unknown }): string {
  return JSON.stringify([settings.clarity, settings.denoise, settings.centre]);
}

/** A file-name-safe key for `media` (FNV-1a over its name and size). */
export function mediaCacheKey(media: { name: string; size: number }): string {
  let h = 0x811c9dc5;
  for (const ch of `${media.name}\u0000${media.size}`) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16).padStart(8, "0")}-${media.size}`;
}

async function cacheDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(DIR, { create: true });
  } catch {
    return null;
  }
}

async function readMeta(dir: FileSystemDirectoryHandle, key: string): Promise<Meta | null> {
  try {
    const file = await (await dir.getFileHandle(`${key}.json`)).getFile();
    const meta = JSON.parse(await file.text()) as Partial<Meta>;
    if (typeof meta.request !== "string" || typeof meta.bytes !== "number") return null;
    return {
      request: meta.request,
      settings: typeof meta.settings === "string" ? meta.settings : "",
      bytes: meta.bytes,
      loudnessShiftDb: typeof meta.loudnessShiftDb === "number" ? meta.loudnessShiftDb : null,
      usedAt: typeof meta.usedAt === "number" ? meta.usedAt : 0,
    };
  } catch {
    return null;
  }
}

async function writeFile(dir: FileSystemDirectoryHandle, name: string, data: Blob | string): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

async function remove(dir: FileSystemDirectoryHandle, key: string): Promise<void> {
  // The JSON first: without it the WAV is never read.
  for (const name of [`${key}.json`, `${key}.wav`]) await dir.removeEntry(name).catch(() => {});
}

/**
 * The cached render of `media` for clean-up `request` (a stable key), or —
 * before the request is known — for the clean-up `settings` (a stable key)
 * that asked for it. Null when there's none.
 */
export async function readCachedTrack(
  media: File,
  match: { request: string } | { settings: string }
): Promise<CachedTrack | null> {
  const dir = await cacheDir();
  if (!dir) return null;
  const key = mediaCacheKey(media);
  const meta = await readMeta(dir, key);
  if (!meta || ("request" in match ? meta.request !== match.request : meta.settings !== match.settings)) return null;
  try {
    const file = await (await dir.getFileHandle(`${key}.wav`)).getFile();
    if (file.size !== meta.bytes) {
      await remove(dir, key);
      return null;
    }
    await writeFile(dir, `${key}.json`, JSON.stringify({ ...meta, usedAt: Date.now() })).catch(() => {});
    return { file, request: meta.request, loudnessShiftDb: meta.loudnessShiftDb };
  } catch {
    return null;
  }
}

/**
 * Keep `audio`, the render of `media` for `request` (asked for by
 * `settings`), replacing the recording's previous one. Returns the
 * disk-backed copy to play, or null when it couldn't be kept (then play
 * `audio` itself).
 */
export async function writeCachedTrack(
  media: File,
  keys: { request: string; settings: string },
  audio: Blob,
  loudnessShiftDb: number | null
): Promise<File | null> {
  const dir = await cacheDir();
  if (!dir) return null;
  const key = mediaCacheKey(media);
  try {
    await remove(dir, key);
    await writeFile(dir, `${key}.wav`, audio);
    const meta: Meta = { ...keys, bytes: audio.size, loudnessShiftDb, usedAt: Date.now() };
    await writeFile(dir, `${key}.json`, JSON.stringify(meta));
    await evict(dir, key);
    return await (await dir.getFileHandle(`${key}.wav`)).getFile();
  } catch (err) {
    console.warn("Couldn't keep the clean-up preview on disk.", err);
    await remove(dir, key);
    return null;
  }
}

/** Drop the least recently used entries past the limits, never `keep`. */
async function evict(dir: FileSystemDirectoryHandle, keep: string): Promise<void> {
  const entries: { key: string; meta: Meta | null }[] = [];
  const names = new Set<string>();
  for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.add(name);
  for (const name of names) {
    if (!name.endsWith(".wav")) continue;
    const key = name.slice(0, -4);
    entries.push({ key, meta: names.has(`${key}.json`) ? await readMeta(dir, key) : null });
  }
  // Orphans (a WAV whose write never finished) go first, then the oldest.
  entries.sort((a, b) => (a.meta?.usedAt ?? -1) - (b.meta?.usedAt ?? -1));
  let count = entries.length;
  let bytes = entries.reduce((sum, e) => sum + (e.meta?.bytes ?? 0), 0);
  for (const e of entries) {
    if (e.key === keep) continue;
    if (e.meta && count <= MAX_ENTRIES && bytes <= MAX_BYTES) break;
    await remove(dir, e.key);
    count--;
    bytes -= e.meta?.bytes ?? 0;
  }
}
