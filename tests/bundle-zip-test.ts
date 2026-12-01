/**
 * The bundle ZIP layer: CRC-32, the streaming writer (including ZIP64 for
 * media over 4 GiB, without allocating it), and the bounded reader against
 * malformed, truncated and foreign archives.
 */

import { crc32, crc32Blob, crc32Update } from "../lib/bundle/crc32";
import { ZipError, ZipReader, type ZipReaderLimits } from "../lib/bundle/zipReader";
import { BlobZipSink, ZipWriter, type ZipSink } from "../lib/bundle/zipWriter";
import { zipStore } from "../lib/zipStore";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

async function expectZipError(
  run: () => Promise<unknown>,
  code: ZipError["code"],
  label: string
): Promise<void> {
  try {
    await run();
  } catch (err) {
    assert(err instanceof ZipError, `${label}: expected ZipError, got ${String(err)}`);
    assert(err.code === code, `${label}: expected "${code}", got "${err.code}" (${err.message})`);
    return;
  }
  throw new Error(`${label}: expected a ZipError "${code}"`);
}

async function buildZip(
  entries: Array<[string, Uint8Array | string]>
): Promise<Uint8Array> {
  const sink = new BlobZipSink();
  const writer = new ZipWriter(sink);
  for (const [name, data] of entries) await writer.addBytes(name, data);
  await writer.finish();
  return new Uint8Array(await sink.toBlob().arrayBuffer());
}

async function main() {
  // --- CRC-32 --------------------------------------------------------------
  assert(crc32(enc("123456789")) === 0xcbf43926, "CRC-32 check value");
  assert(crc32(new Uint8Array(0)) === 0, "CRC of nothing");
  const sample = new Uint8Array(100_003);
  for (let i = 0; i < sample.length; i++) sample[i] = (i * 31 + 7) & 0xff;
  const whole = crc32(sample);
  for (const cut of [0, 1, 7, 8, 9, 4096, 99_999]) {
    const split = crc32Update(crc32Update(0, sample.subarray(0, cut)), sample.subarray(cut));
    assert(split === whole, `incremental CRC split at ${cut}`);
  }
  // Byte-at-a-time reference.
  let ref = 0xffffffff;
  for (const byte of sample) {
    ref ^= byte;
    for (let k = 0; k < 8; k++) ref = ref & 1 ? 0xedb88320 ^ (ref >>> 1) : ref >>> 1;
  }
  assert((ref ^ 0xffffffff) >>> 0 === whole, "slice-by-8 matches bitwise CRC");
  let seen = 0;
  assert((await crc32Blob(new Blob([sample]), { onBytes: (d) => (seen = d) })) === whole, "CRC of a Blob");
  assert(seen === sample.length, "Blob CRC reports progress to the end");

  // The DOCX writer shares the format: its archives read back too.
  const docx = zipStore([{ path: "word/document.xml", data: "<w/>" }]);
  const docxZip = await ZipReader.open(new Blob([docx as BlobPart]));
  assert(dec(await docxZip.bytes(docxZip.get("word/document.xml")!, 100)) === "<w/>", "reads zipStore output");

  // --- Writer → reader round trip -----------------------------------------
  const bytes = await buildZip([
    ["manifest.json", '{"hello":"wörld"}'],
    ["media/clip ✂️.wav", sample],
    ["empty", new Uint8Array(0)],
  ]);
  const zip = await ZipReader.open(new Blob([bytes as BlobPart]));
  assert(zip.entries.length === 3, "three entries");
  assert(dec(await zip.bytes(zip.get("manifest.json")!, 1000)) === '{"hello":"wörld"}', "manifest bytes");
  const media = zip.get("media/clip ✂️.wav");
  assert(media && media.size === sample.length && media.crc === whole, "UTF-8 name, size, CRC");
  const mediaBlob = await zip.blob(media!, "audio/wav");
  assert(mediaBlob.size === sample.length && mediaBlob.type === "audio/wav", "media slice");
  assert(crc32(new Uint8Array(await mediaBlob.arrayBuffer())) === whole, "media slice bytes");
  let verified = 0;
  await zip.verify(media!, { onBytes: (d) => (verified = d) });
  assert(verified === sample.length, "verify reports progress");
  assert((await zip.bytes(zip.get("empty")!, 0)).length === 0, "empty entry");
  await expectZipError(() => zip.bytes(media!, 10), "too-large", "bytes() honours its cap");

  // The writer rejects duplicate names and use after finish.
  {
    const writer = new ZipWriter(new BlobZipSink());
    await writer.addBytes("a", "1");
    let threw = false;
    try {
      await writer.addBytes("a", "2");
    } catch {
      threw = true;
    }
    assert(threw, "duplicate entry names rejected by the writer");
  }

  // A streamed entry gets its CRC patched into the local header.
  {
    const sink = new BlobZipSink();
    const writer = new ZipWriter(sink);
    const data = new Blob([sample]);
    await writer.addEntry("streamed", data.size, async () => {
      const crc = await crc32Blob(data);
      sink.appendBlob(data);
      return crc;
    });
    await writer.finish();
    const out = new Uint8Array(await sink.toBlob().arrayBuffer());
    const view = new DataView(out.buffer);
    assert(view.getUint32(14, true) === whole, "local header CRC patched");
    const r = await ZipReader.open(new Blob([out as BlobPart]));
    await r.verify(r.get("streamed")!);
  }

  // --- ZIP64: a 5 GiB entry, never allocated --------------------------------
  {
    // A sink that keeps the records and remembers where the (virtual) media is.
    const segments: Array<{ offset: number; bytes: Uint8Array }> = [];
    let length = 0;
    const sparse: ZipSink = {
      async write(b) {
        segments.push({ offset: length, bytes: b.slice() });
        length += b.length;
      },
      async patch(offset, b) {
        const seg = segments.find((s) => offset >= s.offset && offset + b.length <= s.offset + s.bytes.length);
        assert(seg, "patch lands in a written record");
        seg!.bytes.set(b, offset - seg!.offset);
      },
    };
    const BIG = 5 * 1024 ** 3 + 123;
    const FAKE_CRC = 0x1234abcd;
    const writer = new ZipWriter(sparse);
    await writer.addBytes("manifest.json", "{}");
    await writer.addEntry("media/huge.mov", BIG, async () => {
      length += BIG; // the bytes are "written" as zeros
      return FAKE_CRC;
    });
    await writer.addBytes("after.txt", "tail"); // local header offset > 4 GiB
    const total = await writer.finish();
    assert(total === length, "finish() returns the archive size");

    // A Blob stand-in over the sparse layout (zeros between records).
    const fake = (start: number, end: number): Blob =>
      ({
        size: end - start,
        type: "",
        slice(a = 0, b = end - start) {
          return fake(start + a, start + Math.min(b, end - start));
        },
        async arrayBuffer() {
          const out = new Uint8Array(end - start);
          for (const seg of segments) {
            const s = Math.max(start, seg.offset);
            const e = Math.min(end, seg.offset + seg.bytes.length);
            if (s < e) out.set(seg.bytes.subarray(s - seg.offset, e - seg.offset), s - start);
          }
          return out.buffer;
        },
      }) as unknown as Blob;

    const big = await ZipReader.open(fake(0, length));
    const huge = big.get("media/huge.mov");
    assert(huge && huge.size === BIG && huge.crc === FAKE_CRC, "ZIP64 size read back");
    const after = big.get("after.txt");
    assert(after && after.localHeaderOffset > 0xffffffff, "ZIP64 offset read back");
    assert(dec(await big.bytes(after!, 10)) === "tail", "entry past 4 GiB reads back");
    assert((await big.blob(huge!)).size === BIG, "huge slice has the right size");
  }

  // --- Malformed input -----------------------------------------------------
  await expectZipError(() => ZipReader.open(new Blob([])), "not-zip", "empty file");
  await expectZipError(() => ZipReader.open(new Blob(["just some text, not a zip at all"])), "not-zip", "text file");
  const noise = new Uint8Array(70_000);
  for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
  await expectZipError(() => ZipReader.open(new Blob([noise])), "not-zip", "random bytes");

  // Truncated: the end record is gone.
  await expectZipError(
    () => ZipReader.open(new Blob([bytes.slice(0, bytes.length - 10) as BlobPart])),
    "not-zip",
    "truncated tail"
  );
  // Truncated at the front: the directory points past what's left.
  await expectZipError(
    () => ZipReader.open(new Blob([bytes.slice(5000) as BlobPart])),
    "corrupt",
    "truncated head"
  );

  /** Offsets into `bytes` of the central directory and end record. */
  const eocdAt = bytes.length - 22;
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const cdAt = view.getUint32(eocdAt + 16, true);
  const mutate = (fn: (v: DataView, b: Uint8Array) => void) => {
    const copy = bytes.slice();
    fn(new DataView(copy.buffer), copy);
    return new Blob([copy as BlobPart]);
  };

  // Flipped byte in the manifest data: its checksum fails.
  {
    const nameLen = view.getUint16(26, true);
    const bad = mutate((_v, b) => {
      b[30 + nameLen] ^= 0xff;
    });
    const r = await ZipReader.open(bad);
    await expectZipError(() => r.bytes(r.get("manifest.json")!, 1000), "corrupt", "manifest checksum");
  }
  // Flipped byte in the media: verify fails.
  {
    const r0 = await ZipReader.open(new Blob([bytes as BlobPart]));
    const m = r0.get("media/clip ✂️.wav")!;
    const nameLen = view.getUint16(m.localHeaderOffset + 26, true);
    const bad = mutate((_v, b) => {
      b[m.localHeaderOffset + 30 + nameLen + 500] ^= 0x01;
    });
    const r = await ZipReader.open(bad);
    await expectZipError(() => r.verify(r.get("media/clip ✂️.wav")!), "corrupt", "media checksum");
  }
  // Deflate (method 8) as another zip tool would write: unsupported.
  await expectZipError(
    () => ZipReader.open(mutate((v) => v.setUint16(cdAt + 10, 8, true))),
    "unsupported",
    "compressed entry"
  );
  // Encrypted flag.
  await expectZipError(
    () => ZipReader.open(mutate((v) => v.setUint16(cdAt + 8, 0x0801, true))),
    "unsupported",
    "encrypted entry"
  );
  // Multi-disk.
  await expectZipError(
    () => ZipReader.open(mutate((v) => v.setUint16(eocdAt + 4, 1, true))),
    "unsupported",
    "spanned archive"
  );
  // Directory said to be somewhere it isn't.
  await expectZipError(
    () => ZipReader.open(mutate((v) => v.setUint32(eocdAt + 16, cdAt + 3, true))),
    "corrupt",
    "bad directory offset"
  );
  await expectZipError(
    () => ZipReader.open(mutate((v) => v.setUint32(eocdAt + 12, 0x7fffffff, true))),
    "too-large",
    "huge directory size"
  );
  // Entry size that runs past the directory.
  await expectZipError(
    () =>
      ZipReader.open(
        mutate((v) => {
          v.setUint32(cdAt + 20, 0x7ffffff0, true);
          v.setUint32(cdAt + 24, 0x7ffffff0, true);
        })
      ),
    "corrupt",
    "entry out of bounds"
  );
  // Stored entry whose two sizes disagree.
  await expectZipError(
    () => ZipReader.open(mutate((v) => v.setUint32(cdAt + 20, 1, true))),
    "corrupt",
    "size mismatch"
  );
  // Entry count over the limit.
  {
    const many = await buildZip(Array.from({ length: 10 }, (_, i) => [`f${i}`, "x"] as [string, string]));
    const limits: ZipReaderLimits = { maxEntries: 5, maxDirectoryBytes: 1 << 20 };
    await expectZipError(() => ZipReader.open(new Blob([many as BlobPart]), limits), "too-large", "entry limit");
  }
  // Duplicate names (hand-made: rename the second entry to the first).
  {
    const two = await buildZip([
      ["aaaa", "1"],
      ["bbbb", "2"],
    ]);
    const tv = new DataView(two.buffer, two.byteOffset);
    const cd = tv.getUint32(two.length - 22 + 16, true);
    const secondCd = cd + 46 + 4;
    two.set(enc("aaaa"), secondCd + 46);
    await expectZipError(() => ZipReader.open(new Blob([two as BlobPart])), "corrupt", "duplicate names");
  }
  // Bad local header signature.
  {
    const bad = mutate((v) => v.setUint32(0, 0xdeadbeef, true));
    const r = await ZipReader.open(bad);
    await expectZipError(() => r.bytes(r.get("manifest.json")!, 1000), "corrupt", "bad local header");
  }
  // Invalid UTF-8 name.
  await expectZipError(
    () => ZipReader.open(mutate((_v, b) => (b[cdAt + 46] = 0xff))),
    "corrupt",
    "non-UTF-8 name"
  );

  console.log("ALL BUNDLE ZIP TESTS PASSED");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
