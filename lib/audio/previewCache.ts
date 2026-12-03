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
 * One entry per recording, keyed by the media file's name, size and first
 * and last 64 KiB ({@link mediaKeyOf}): a render depends only on the media
 * and the clean-up request, so two projects of the same file share it, and
 * two recordings that merely share a name and length (WAV takes of equal
 * duration) don't. An entry is a JSON naming the request it was rendered
 * for, the settings that asked for it and its WAV; the JSON is written last
 * and read first, so a half-written WAV is never used.
 *
 * Each write is a new WAV, and the one it replaces is deleted only at the
 * next write: playback may still be reading it (outside the window, until
 * the new render is installed), and a file-backed blob can't be read once
 * its file is gone.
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
/** How much of each end of the media goes into its key. */
const FINGERPRINT_BYTES = 64 * 1024;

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
  /** The entry's WAV in the cache directory. */
  wav: string;
  bytes: number;
  loudnessShiftDb: number | null;
  usedAt: number;
}

/** A stable key for the clean-up settings that decide the render (not what fills a mute). */
export function cleanupSettingsKey(settings: { clarity: unknown; denoise: unknown; centre: unknown }): string {
  return JSON.stringify([settings.clarity, settings.denoise, settings.centre]);
}

/**
 * A file-name-safe key for media with this name and size and these bytes
 * from its start and end (FNV-1a over all three).
 */
export function mediaCacheKey(media: { name: string; size: number }, sample: Uint8Array = new Uint8Array()): string {
  let h = 0x811c9dc5;
  const mix = (byte: number) => {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  for (const ch of `${media.name}\u0000${media.size}\u0000`) mix(ch.codePointAt(0)!);
  for (const byte of sample) mix(byte);
  return `${h.toString(16).padStart(8, "0")}-${media.size}`;
}

/** {@link mediaCacheKey} for `media`, reading its first and last {@link FINGERPRINT_BYTES}. */
export async function mediaKeyOf(media: File): Promise<string> {
  const head = media.slice(0, FINGERPRINT_BYTES);
  const tail = media.slice(Math.max(FINGERPRINT_BYTES, media.size - FINGERPRINT_BYTES));
  const bytes = new Uint8Array(await new Blob([head, tail]).arrayBuffer());
  return mediaCacheKey(media, bytes);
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
    if (typeof meta.request !== "string" || typeof meta.bytes !== "number" || typeof meta.wav !== "string") {
      return null;
    }
    return {
      request: meta.request,
      settings: typeof meta.settings === "string" ? meta.settings : "",
      wav: meta.wav,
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

async function listNames(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = [];
  for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
  return names;
}

/** Remove `key`'s files, all of them or all but `keepWav`. */
async function removeFiles(dir: FileSystemDirectoryHandle, key: string, keepWav?: string): Promise<void> {
  // The JSON first (when it goes): without it no WAV of the entry is read.
  if (!keepWav) await dir.removeEntry(`${key}.json`).catch(() => {});
  for (const name of await listNames(dir)) {
    if (name.startsWith(`${key}.`) && name.endsWith(".wav") && name !== keepWav) {
      await dir.removeEntry(name).catch(() => {});
    }
  }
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
  try {
    const key = await mediaKeyOf(media);
    const meta = await readMeta(dir, key);
    if (!meta || ("request" in match ? meta.request !== match.request : meta.settings !== match.settings)) return null;
    const file = await (await dir.getFileHandle(meta.wav)).getFile();
    if (file.size !== meta.bytes) {
      await removeFiles(dir, key);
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
 * `settings`), in place of the recording's previous one. Returns the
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
  let key: string | null = null;
  let wav: string | null = null;
  try {
    key = await mediaKeyOf(media);
    // Older renders go, but not the current one: it may still be playing.
    const current = await readMeta(dir, key);
    await removeFiles(dir, key, current?.wav ?? "");
    wav = `${key}.${Date.now().toString(36)}.wav`;
    await writeFile(dir, wav, audio);
    const meta: Meta = { ...keys, wav, bytes: audio.size, loudnessShiftDb, usedAt: Date.now() };
    await writeFile(dir, `${key}.json`, JSON.stringify(meta));
    await evict(dir, key);
    return await (await dir.getFileHandle(wav)).getFile();
  } catch (err) {
    console.warn("Couldn't keep the clean-up preview on disk.", err);
    if (wav) await dir.removeEntry(wav).catch(() => {});
    return null;
  }
}

/** Drop the least recently used entries past the limits, and WAVs no entry names; never `keep`'s. */
async function evict(dir: FileSystemDirectoryHandle, keep: string): Promise<void> {
  const names = await listNames(dir);
  const keys = names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
  const entries: { key: string; meta: Meta | null }[] = [];
  for (const key of keys) entries.push({ key, meta: await readMeta(dir, key) });
  // WAVs whose entry is gone (a write that never finished, or an old format).
  const owned = new Set(keys);
  for (const name of names) {
    if (name.endsWith(".wav") && !owned.has(name.slice(0, name.indexOf(".")))) {
      await dir.removeEntry(name).catch(() => {});
    }
  }
  // Unreadable entries first, then the oldest.
  entries.sort((a, b) => (a.meta?.usedAt ?? -1) - (b.meta?.usedAt ?? -1));
  let count = entries.length;
  let bytes = entries.reduce((sum, e) => sum + (e.meta?.bytes ?? 0), 0);
  for (const e of entries) {
    if (e.key === keep) continue;
    if (e.meta && count <= MAX_ENTRIES && bytes <= MAX_BYTES) break;
    await removeFiles(dir, e.key);
    count--;
    bytes -= e.meta?.bytes ?? 0;
  }
}
