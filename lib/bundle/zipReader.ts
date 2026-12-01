/**
 * Bounded ZIP reader for untrusted archives, working on a Blob.
 *
 * Reads only the end-of-central-directory records, the central directory
 * (size-capped) and, per entry asked for, its local header. Entry data is
 * handed out as a Blob slice — nothing is read until the caller reads it — so
 * opening a multi-gigabyte bundle costs a few kilobytes of I/O.
 *
 * Only what Rescript writes is supported: stored (uncompressed) entries, no
 * encryption, a single disk; ZIP64 is. Anything else is rejected with a
 * {@link ZipError} rather than guessed at.
 */

import { BLOB_CHUNK_BYTES, crc32Update } from "./crc32";

export type ZipErrorCode =
  /** Not a ZIP archive at all. */
  | "not-zip"
  /** A ZIP, but damaged or self-contradictory (truncated, bad offsets, bad CRC). */
  | "corrupt"
  /** A valid ZIP using a feature this reader doesn't do (compression, encryption, spanning). */
  | "unsupported"
  /** Past one of the reader's limits (entry count, directory or entry size). */
  | "too-large";

export class ZipError extends Error {
  constructor(
    readonly code: ZipErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ZipError";
  }
}

export interface ZipEntry {
  name: string;
  size: number;
  crc: number;
  /** Where the entry's local header starts. */
  localHeaderOffset: number;
}

export interface ZipReaderLimits {
  /** Most entries the central directory may list. */
  maxEntries: number;
  /** Largest central directory, in bytes. */
  maxDirectoryBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipReaderLimits = {
  maxEntries: 64,
  maxDirectoryBytes: 1024 * 1024,
};

const EOCD_SIZE = 22;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD_SIZE = 56;
const MAX_COMMENT = 0xffff;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

const utf8 = new TextDecoder("utf-8", { fatal: true });

async function readRange(blob: Blob, start: number, end: number): Promise<DataView> {
  if (start < 0 || end > blob.size || end < start) {
    throw new ZipError("corrupt", "ZIP structure points outside the file.");
  }
  const buf = await blob.slice(start, end).arrayBuffer();
  if (buf.byteLength !== end - start) throw new ZipError("corrupt", "Short read.");
  return new DataView(buf);
}

function u64(view: DataView, at: number): number {
  const lo = view.getUint32(at, true);
  const hi = view.getUint32(at + 4, true);
  // 2^53 bytes is far past any real file; anything bigger is a lie.
  if (hi > 0x1fffff) throw new ZipError("corrupt", "64-bit ZIP field out of range.");
  return hi * 0x100000000 + lo;
}

export class ZipReader {
  private constructor(
    private readonly file: Blob,
    readonly entries: readonly ZipEntry[],
    /** Where the central directory starts: every entry's data must end before it. */
    private readonly dataEnd: number
  ) {}

  /** Read the directory of `blob`. Throws {@link ZipError}. */
  static async open(blob: Blob, limits: ZipReaderLimits = DEFAULT_ZIP_LIMITS): Promise<ZipReader> {
    if (blob.size < EOCD_SIZE) throw new ZipError("not-zip", "File too small to be a ZIP.");

    // The end record is the last thing in the file, after a comment of up to
    // 64 KiB; the ZIP64 locator, if any, sits just before it.
    const tailStart = Math.max(0, blob.size - (EOCD_SIZE + MAX_COMMENT + ZIP64_LOCATOR_SIZE));
    const tail = await readRange(blob, tailStart, blob.size);
    let eocd = -1;
    for (let i = tail.byteLength - EOCD_SIZE; i >= 0; i--) {
      if (tail.getUint32(i, true) !== 0x06054b50) continue;
      const commentLength = tail.getUint16(i + 20, true);
      if (i + EOCD_SIZE + commentLength === tail.byteLength) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new ZipError("not-zip", "No end of central directory record.");

    const diskNumber = tail.getUint16(eocd + 4, true);
    const cdDisk = tail.getUint16(eocd + 6, true);
    let entriesOnDisk = tail.getUint16(eocd + 8, true);
    let totalEntries = tail.getUint16(eocd + 10, true);
    let cdSize = tail.getUint32(eocd + 12, true);
    let cdOffset = tail.getUint32(eocd + 16, true);
    const eocdAbsolute = tailStart + eocd;
    let directoryEnd = eocdAbsolute;

    const zip64 =
      entriesOnDisk === MAX_U16 ||
      totalEntries === MAX_U16 ||
      cdSize === MAX_U32 ||
      cdOffset === MAX_U32;
    if (zip64) {
      const loc = eocd - ZIP64_LOCATOR_SIZE;
      if (loc < 0 || tail.getUint32(loc, true) !== 0x07064b50) {
        throw new ZipError("corrupt", "Missing ZIP64 locator.");
      }
      if (tail.getUint32(loc + 4, true) !== 0 || tail.getUint32(loc + 16, true) > 1) {
        throw new ZipError("unsupported", "Multi-disk ZIP archives are not supported.");
      }
      const recordOffset = u64(tail, loc + 8);
      const locatorAbsolute = tailStart + loc;
      if (recordOffset + ZIP64_EOCD_SIZE > locatorAbsolute) {
        throw new ZipError("corrupt", "ZIP64 end record out of place.");
      }
      const rec = await readRange(blob, recordOffset, recordOffset + ZIP64_EOCD_SIZE);
      if (rec.getUint32(0, true) !== 0x06064b50) {
        throw new ZipError("corrupt", "Bad ZIP64 end record.");
      }
      if (rec.getUint32(16, true) !== 0 || rec.getUint32(20, true) !== 0) {
        throw new ZipError("unsupported", "Multi-disk ZIP archives are not supported.");
      }
      entriesOnDisk = u64(rec, 24);
      totalEntries = u64(rec, 32);
      cdSize = u64(rec, 40);
      cdOffset = u64(rec, 48);
      directoryEnd = recordOffset;
    } else if (diskNumber !== 0 || cdDisk !== 0) {
      throw new ZipError("unsupported", "Multi-disk ZIP archives are not supported.");
    }

    if (entriesOnDisk !== totalEntries) {
      throw new ZipError("unsupported", "Multi-disk ZIP archives are not supported.");
    }
    if (totalEntries > limits.maxEntries) throw new ZipError("too-large", "Too many ZIP entries.");
    if (cdSize > limits.maxDirectoryBytes) {
      throw new ZipError("too-large", "ZIP central directory too large.");
    }
    if (cdOffset + cdSize > directoryEnd) {
      throw new ZipError("corrupt", "ZIP central directory out of bounds.");
    }

    const cd = await readRange(blob, cdOffset, cdOffset + cdSize);
    const entries: ZipEntry[] = [];
    const seen = new Set<string>();
    let p = 0;
    for (let n = 0; n < totalEntries; n++) {
      if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== 0x02014b50) {
        throw new ZipError("corrupt", "Bad central directory record.");
      }
      const flags = cd.getUint16(p + 8, true);
      const method = cd.getUint16(p + 10, true);
      const crc = cd.getUint32(p + 16, true);
      let compressedSize = cd.getUint32(p + 20, true);
      let size = cd.getUint32(p + 24, true);
      const nameLength = cd.getUint16(p + 28, true);
      const extraLength = cd.getUint16(p + 30, true);
      const commentLength = cd.getUint16(p + 32, true);
      const diskStart = cd.getUint16(p + 34, true);
      let localHeaderOffset = cd.getUint32(p + 42, true);
      const nameStart = p + 46;
      const extraStart = nameStart + nameLength;
      const next = extraStart + extraLength + commentLength;
      if (next > cd.byteLength) throw new ZipError("corrupt", "Central directory record overruns.");

      if (flags & 0x0001) throw new ZipError("unsupported", "Encrypted ZIP entries are not supported.");
      // Reading a ZIP64 extra field for whichever 32-bit fields are maxed out, in spec order.
      if (size === MAX_U32 || compressedSize === MAX_U32 || localHeaderOffset === MAX_U32 || diskStart === MAX_U16) {
        let q = extraStart;
        let found = false;
        while (q + 4 <= extraStart + extraLength) {
          const id = cd.getUint16(q, true);
          const len = cd.getUint16(q + 2, true);
          const body = q + 4;
          if (body + len > extraStart + extraLength) break;
          if (id === 0x0001) {
            let r = body;
            const take = () => {
              if (r + 8 > body + len) throw new ZipError("corrupt", "Short ZIP64 extra field.");
              const v = u64(cd, r);
              r += 8;
              return v;
            };
            if (size === MAX_U32) size = take();
            if (compressedSize === MAX_U32) compressedSize = take();
            if (localHeaderOffset === MAX_U32) localHeaderOffset = take();
            found = true;
            break;
          }
          q = body + len;
        }
        if (!found) throw new ZipError("corrupt", "Missing ZIP64 extra field.");
      }
      if (diskStart !== 0) throw new ZipError("unsupported", "Multi-disk ZIP archives are not supported.");
      if (method !== 0) {
        throw new ZipError("unsupported", "Compressed ZIP entries are not supported.");
      }
      if (compressedSize !== size) throw new ZipError("corrupt", "Stored entry sizes disagree.");

      let name: string;
      try {
        name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + nameStart, nameLength));
      } catch {
        throw new ZipError("corrupt", "ZIP entry name is not valid UTF-8.");
      }
      if (seen.has(name)) throw new ZipError("corrupt", "Duplicate ZIP entry names.");
      seen.add(name);
      if (localHeaderOffset + 30 + size > cdOffset) {
        throw new ZipError("corrupt", "ZIP entry data out of bounds.");
      }
      entries.push({ name, size, crc, localHeaderOffset });
      p = next;
    }
    return new ZipReader(blob, entries, cdOffset);
  }

  get(name: string): ZipEntry | undefined {
    return this.entries.find((e) => e.name === name);
  }

  /** The entry's bytes, as a Blob slice of the archive (nothing is read). */
  async blob(entry: ZipEntry, type = ""): Promise<Blob> {
    const start = await this.dataOffset(entry);
    return this.blobSlice(start, start + entry.size, type);
  }

  /** Read a (small) entry into memory, checking its CRC. */
  async bytes(entry: ZipEntry, maxBytes: number): Promise<Uint8Array> {
    if (entry.size > maxBytes) throw new ZipError("too-large", `"${entry.name}" is too large.`);
    const start = await this.dataOffset(entry);
    const view = await readRange(this.file, start, start + entry.size);
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    if (crc32Update(0, bytes) !== entry.crc) {
      throw new ZipError("corrupt", `"${entry.name}" failed its checksum.`);
    }
    return bytes;
  }

  /**
   * Check a (large) entry's CRC by streaming through it. `onBytes` reports
   * progress; `signal` aborts (rejecting with its reason).
   */
  async verify(
    entry: ZipEntry,
    { onBytes, signal }: { onBytes?: (done: number) => void; signal?: AbortSignal } = {}
  ): Promise<void> {
    const start = await this.dataOffset(entry);
    let crc = 0;
    for (let at = 0; at < entry.size; at += BLOB_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const end = Math.min(entry.size, at + BLOB_CHUNK_BYTES);
      const view = await readRange(this.file, start + at, start + end);
      crc = crc32Update(crc, new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      onBytes?.(end);
    }
    if (crc !== entry.crc) throw new ZipError("corrupt", `"${entry.name}" failed its checksum.`);
  }

  /** Where an entry's data starts, from its local header (whose extra field may differ). */
  private async dataOffset(entry: ZipEntry): Promise<number> {
    const h = await readRange(this.file, entry.localHeaderOffset, entry.localHeaderOffset + 30);
    if (h.getUint32(0, true) !== 0x04034b50) throw new ZipError("corrupt", "Bad local file header.");
    if (h.getUint16(8, true) !== 0) {
      throw new ZipError("unsupported", "Compressed ZIP entries are not supported.");
    }
    const start = entry.localHeaderOffset + 30 + h.getUint16(26, true) + h.getUint16(28, true);
    if (start + entry.size > this.dataEnd) throw new ZipError("corrupt", "ZIP entry data out of bounds.");
    return start;
  }

  private blobSlice(start: number, end: number, type: string): Blob {
    return this.file.slice(start, end, type);
  }
}
