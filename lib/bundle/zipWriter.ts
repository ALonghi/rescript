/**
 * Streaming, store-only (uncompressed) ZIP writer with ZIP64 support.
 *
 * Media is already compressed, so storing it costs nothing in size and lets
 * the writer pass a multi-gigabyte file straight through: the bytes go to a
 * {@link ZipSink} — a list of Blob parts on the web, a file written by the
 * Electron main process on desktop — and are never buffered whole.
 *
 * Each entry's size must be known up front (it decides whether the entry needs
 * ZIP64 fields). Its CRC can be computed while the data streams through: the
 * local header is written with a placeholder and patched afterwards, so the
 * archive needs no data descriptors and any unzip tool reads it.
 */

import { crc32 } from "./crc32";

/** Where the archive's bytes go. Writes are sequential; patches rewrite bytes already written. */
export interface ZipSink {
  /** Append `bytes` at the end of the archive. */
  write(bytes: Uint8Array): Promise<void>;
  /** Overwrite `bytes.length` bytes at `offset` (always inside what was written). */
  patch(offset: number, bytes: Uint8Array): Promise<void>;
}

/** Writes exactly `size` bytes of an entry's data to the sink; resolves to their CRC-32. */
export type EntryDataWriter = (sink: ZipSink) => Promise<number>;

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;
/** "Version needed to extract": 2.0 for plain stored entries, 4.5 for ZIP64. */
const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;
/** General purpose flag bit 11: names are UTF-8. */
const FLAG_UTF8 = 0x0800;
const ZIP64_EXTRA_ID = 0x0001;

/** Byte offset of the CRC-32 field in a local file header. */
const LOCAL_CRC_OFFSET = 14;

class ByteWriter {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos = 0;

  constructor(length: number) {
    this.bytes = new Uint8Array(length);
    this.view = new DataView(this.bytes.buffer);
  }

  u16(n: number): this {
    this.view.setUint16(this.pos, n, true);
    this.pos += 2;
    return this;
  }

  u32(n: number): this {
    this.view.setUint32(this.pos, n >>> 0, true);
    this.pos += 4;
    return this;
  }

  /** Unsigned 64-bit from a safe integer. */
  u64(n: number): this {
    this.view.setUint32(this.pos, n % 0x100000000, true);
    this.view.setUint32(this.pos + 4, Math.floor(n / 0x100000000), true);
    this.pos += 8;
    return this;
  }

  raw(data: Uint8Array): this {
    this.bytes.set(data, this.pos);
    this.pos += data.length;
    return this;
  }

  done(): Uint8Array {
    if (this.pos !== this.bytes.length) throw new Error("ZIP record size mismatch.");
    return this.bytes;
  }
}

/** MS-DOS date and time fields for `date` (local time, two-second resolution). */
function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

interface WrittenEntry {
  name: Uint8Array;
  size: number;
  crc: number;
  offset: number;
}

function u32Bytes(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

export class ZipWriter {
  private offset = 0;
  private readonly entries: WrittenEntry[] = [];
  private readonly names = new Set<string>();
  private readonly stamp: { time: number; date: number };
  private finished = false;

  constructor(
    private readonly sink: ZipSink,
    { date = new Date() }: { date?: Date } = {}
  ) {
    this.stamp = dosDateTime(date);
  }

  /** Bytes written so far. */
  get size(): number {
    return this.offset;
  }

  /** Add a small entry held in memory. */
  async addBytes(path: string, data: Uint8Array | string): Promise<void> {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const crc = crc32(bytes);
    await this.addEntry(path, bytes.length, async (sink) => {
      await sink.write(bytes);
      return crc;
    }, crc);
  }

  /**
   * Add an entry of `size` bytes that `writeData` streams to the sink. The
   * local header goes out first with the CRC left blank, then is patched with
   * what `writeData` returns (unless `knownCrc` is given).
   */
  async addEntry(
    path: string,
    size: number,
    writeData: EntryDataWriter,
    knownCrc?: number
  ): Promise<void> {
    if (this.finished) throw new Error("ZIP already finished.");
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid ZIP entry size.");
    if (this.names.has(path)) throw new Error(`Duplicate ZIP entry: ${path}`);
    this.names.add(path);

    const name = new TextEncoder().encode(path);
    if (name.length > MAX_U16) throw new Error("ZIP entry name too long.");
    const zip64 = size >= MAX_U32;
    const extraLength = zip64 ? 20 : 0;
    const header = new ByteWriter(30 + name.length + extraLength)
      .u32(0x04034b50)
      .u16(zip64 ? VERSION_ZIP64 : VERSION_DEFAULT)
      .u16(FLAG_UTF8)
      .u16(0) // stored
      .u16(this.stamp.time)
      .u16(this.stamp.date)
      .u32(knownCrc ?? 0)
      .u32(zip64 ? MAX_U32 : size)
      .u32(zip64 ? MAX_U32 : size)
      .u16(name.length)
      .u16(extraLength)
      .raw(name);
    if (zip64) header.u16(ZIP64_EXTRA_ID).u16(16).u64(size).u64(size);

    const headerOffset = this.offset;
    const headerBytes = header.done();
    await this.sink.write(headerBytes);
    this.offset += headerBytes.length;

    const crc = (await writeData(this.sink)) >>> 0;
    this.offset += size;
    if (knownCrc === undefined) {
      await this.sink.patch(headerOffset + LOCAL_CRC_OFFSET, u32Bytes(crc));
    } else if (crc !== knownCrc >>> 0) {
      throw new Error("ZIP entry CRC changed while writing.");
    }
    this.entries.push({ name, size, crc, offset: headerOffset });
  }

  /** Write the central directory (and ZIP64 records if needed). Returns the archive size. */
  async finish(): Promise<number> {
    if (this.finished) throw new Error("ZIP already finished.");
    this.finished = true;

    const cdOffset = this.offset;
    const records: Uint8Array[] = [];
    for (const entry of this.entries) {
      const bigSize = entry.size >= MAX_U32;
      const bigOffset = entry.offset >= MAX_U32;
      const extraLength = bigSize || bigOffset ? 4 + (bigSize ? 16 : 0) + (bigOffset ? 8 : 0) : 0;
      const zip64 = extraLength > 0;
      const record = new ByteWriter(46 + entry.name.length + extraLength)
        .u32(0x02014b50)
        .u16(zip64 ? VERSION_ZIP64 : VERSION_DEFAULT) // made by (MS-DOS)
        .u16(zip64 ? VERSION_ZIP64 : VERSION_DEFAULT)
        .u16(FLAG_UTF8)
        .u16(0)
        .u16(this.stamp.time)
        .u16(this.stamp.date)
        .u32(entry.crc)
        .u32(bigSize ? MAX_U32 : entry.size)
        .u32(bigSize ? MAX_U32 : entry.size)
        .u16(entry.name.length)
        .u16(extraLength)
        .u16(0) // comment
        .u16(0) // disk number start
        .u16(0) // internal attributes
        .u32(0) // external attributes
        .u32(bigOffset ? MAX_U32 : entry.offset)
        .raw(entry.name);
      if (zip64) {
        record.u16(ZIP64_EXTRA_ID).u16(extraLength - 4);
        if (bigSize) record.u64(entry.size).u64(entry.size);
        if (bigOffset) record.u64(entry.offset);
      }
      records.push(record.done());
    }

    let cdSize = 0;
    for (const r of records) cdSize += r.length;
    for (const r of records) await this.sink.write(r);
    this.offset += cdSize;

    const count = this.entries.length;
    const needZip64 = count >= MAX_U16 || cdSize >= MAX_U32 || cdOffset >= MAX_U32;
    if (needZip64) {
      const zip64EocdOffset = this.offset;
      const zip64Eocd = new ByteWriter(56)
        .u32(0x06064b50)
        .u64(44) // size of the rest of this record
        .u16(VERSION_ZIP64)
        .u16(VERSION_ZIP64)
        .u32(0)
        .u32(0)
        .u64(count)
        .u64(count)
        .u64(cdSize)
        .u64(cdOffset)
        .done();
      const locator = new ByteWriter(20)
        .u32(0x07064b50)
        .u32(0)
        .u64(zip64EocdOffset)
        .u32(1)
        .done();
      await this.sink.write(zip64Eocd);
      await this.sink.write(locator);
      this.offset += zip64Eocd.length + locator.length;
    }

    const eocd = new ByteWriter(22)
      .u32(0x06054b50)
      .u16(0)
      .u16(0)
      .u16(needZip64 ? MAX_U16 : count)
      .u16(needZip64 ? MAX_U16 : count)
      .u32(needZip64 ? MAX_U32 : cdSize)
      .u32(needZip64 ? MAX_U32 : cdOffset)
      .u16(0)
      .done();
    await this.sink.write(eocd);
    this.offset += eocd.length;
    return this.offset;
  }
}

/**
 * A sink that collects the archive as Blob parts: small records as bytes,
 * large entries as Blob references (so a media Blob is not copied). Patches
 * rewrite the byte parts in place before {@link BlobZipSink.toBlob}.
 */
export class BlobZipSink implements ZipSink {
  private readonly parts: Array<{ offset: number; part: Uint8Array | Blob }> = [];
  private length = 0;

  async write(bytes: Uint8Array): Promise<void> {
    this.parts.push({ offset: this.length, part: bytes });
    this.length += bytes.length;
  }

  /** Append a Blob without reading it (the caller supplies its CRC separately). */
  appendBlob(blob: Blob): void {
    this.parts.push({ offset: this.length, part: blob });
    this.length += blob.size;
  }

  async patch(offset: number, bytes: Uint8Array): Promise<void> {
    for (const { offset: start, part } of this.parts) {
      const end = start + (part instanceof Blob ? part.size : part.length);
      if (offset >= start && offset + bytes.length <= end) {
        if (part instanceof Blob) break;
        part.set(bytes, offset - start);
        return;
      }
    }
    throw new Error("ZIP patch outside a header.");
  }

  toBlob(type = "application/zip"): Blob {
    return new Blob(
      this.parts.map(({ part }) => part as BlobPart),
      { type }
    );
  }
}
