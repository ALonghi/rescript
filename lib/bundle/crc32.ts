/**
 * CRC-32 (IEEE 802.3, the one ZIP uses), incremental and slice-by-8 so a
 * multi-gigabyte media file can be checksummed in chunks at disk speed.
 */

const TABLES = (() => {
  const t = new Uint32Array(8 * 256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  for (let i = 0; i < 256; i++) {
    for (let k = 1; k < 8; k++) {
      const prev = t[(k - 1) * 256 + i];
      t[k * 256 + i] = (prev >>> 8) ^ t[prev & 0xff];
    }
  }
  return t;
})();

/**
 * Extend `crc` (the finished CRC of everything before `data`; 0 to start)
 * over `data`. `crc32Update(crc32Update(0, a), b)` equals the CRC of `a ++ b`.
 */
export function crc32Update(crc: number, data: Uint8Array): number {
  const t = TABLES;
  let c = ~crc >>> 0;
  let i = 0;
  const end8 = data.length - (data.length % 8);
  while (i < end8) {
    const a =
      (c ^ (data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24))) >>> 0;
    const b = (data[i + 4] | (data[i + 5] << 8) | (data[i + 6] << 16) | (data[i + 7] << 24)) >>> 0;
    c =
      t[1792 + (a & 0xff)] ^
      t[1536 + ((a >>> 8) & 0xff)] ^
      t[1280 + ((a >>> 16) & 0xff)] ^
      t[1024 + (a >>> 24)] ^
      t[768 + (b & 0xff)] ^
      t[512 + ((b >>> 8) & 0xff)] ^
      t[256 + ((b >>> 16) & 0xff)] ^
      t[b >>> 24];
    i += 8;
  }
  for (; i < data.length; i++) c = t[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** CRC-32 of `data`. */
export function crc32(data: Uint8Array): number {
  return crc32Update(0, data);
}

/** Chunk size for reading Blobs: big enough to be fast, small enough not to matter. */
export const BLOB_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * CRC-32 of a Blob, read `BLOB_CHUNK_BYTES` at a time (never all of it at
 * once). `onBytes` reports how many bytes have been read so far.
 */
export async function crc32Blob(
  blob: Blob,
  { onBytes, signal }: { onBytes?: (done: number) => void; signal?: AbortSignal } = {}
): Promise<number> {
  let crc = 0;
  for (let offset = 0; offset < blob.size; offset += BLOB_CHUNK_BYTES) {
    signal?.throwIfAborted();
    const chunk = new Uint8Array(await blob.slice(offset, offset + BLOB_CHUNK_BYTES).arrayBuffer());
    crc = crc32Update(crc, chunk);
    onBytes?.(Math.min(blob.size, offset + chunk.byteLength));
  }
  return crc;
}
