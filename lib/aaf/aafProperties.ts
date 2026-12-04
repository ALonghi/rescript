/**
 * An AAF object's `properties` stream, and the values the export writes into
 * one (AAF's structured storage, as pyaaf2 writes it).
 *
 * A stream is a 4-byte header — 0x4c ('L', little-endian), a version and the
 * entry count — then an entry per property (its pid, storage format and data
 * size, 16 bits each), then the properties' data in that order. A property
 * whose data changes size (a string) moves the ones after it, so a stream is
 * rewritten whole: {@link withProperty}.
 *
 * Values: integers little-endian; a Rational as two Int32s (numerator,
 * denominator); a String as UTF-16LE ending in a 0 character; an Indirect
 * (a ConstantValue's or ControlPoint's Value, a TaggedValue's) as 'L', the
 * value's type ID in AAF's byte order, then the value.
 */

export interface Rational {
  num: number;
  den: number;
}

interface Entry {
  pid: number;
  format: number;
  data: Uint8Array;
}

const INT32_MAX = 0x7fff_ffff;

function readEntries(stream: Uint8Array): { version: number; entries: Entry[] } {
  if (stream.length < 4 || stream[0] !== 0x4c) throw new Error("Invalid AAF property stream.");
  const count = stream[2] | (stream[3] << 8);
  const entries: Entry[] = [];
  let header = 4;
  let data = 4 + count * 6;
  for (let i = 0; i < count; i++) {
    const pid = stream[header] | (stream[header + 1] << 8);
    const format = stream[header + 2] | (stream[header + 3] << 8);
    const size = stream[header + 4] | (stream[header + 5] << 8);
    if (data + size > stream.length) throw new Error("Truncated AAF property stream.");
    entries.push({ pid, format, data: stream.subarray(data, data + size) });
    header += 6;
    data += size;
  }
  return { version: stream[1], entries };
}

/** Property `pid`'s data in `stream`, or null when it has none. */
export function property(stream: Uint8Array, pid: number): Uint8Array | null {
  return readEntries(stream).entries.find((e) => e.pid === pid)?.data ?? null;
}

/** `stream` with property `pid`'s data replaced by `data` (which may be another size); throws if it has none. */
export function withProperty(stream: Uint8Array, pid: number, data: Uint8Array): Uint8Array {
  const { version, entries } = readEntries(stream);
  const at = entries.findIndex((e) => e.pid === pid);
  if (at < 0) throw new Error(`AAF object has no property ${pid.toString(16)}.`);
  if (data.length > 0xffff) throw new Error("AAF property too long.");
  entries[at] = { ...entries[at], data };
  const out = new Uint8Array(4 + entries.length * 6 + entries.reduce((n, e) => n + e.data.length, 0));
  out.set([0x4c, version, entries.length & 0xff, entries.length >> 8]);
  let header = 4;
  let offset = 4 + entries.length * 6;
  for (const e of entries) {
    out.set([e.pid & 0xff, e.pid >> 8, e.format & 0xff, e.format >> 8, e.data.length & 0xff, e.data.length >> 8], header);
    out.set(e.data, offset);
    header += 6;
    offset += e.data.length;
  }
  return out;
}

export function int32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value, true);
  return out;
}

export function int64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(value), true);
  return out;
}

export function rational(value: Rational): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setInt32(0, value.num, true);
  view.setInt32(4, value.den, true);
  return out;
}

/** A String: UTF-16LE, then a 0 character. */
export function string(value: string): Uint8Array {
  const out = new Uint8Array(value.length * 2 + 2);
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    out[i * 2] = c & 0xff;
    out[i * 2 + 1] = c >> 8;
  }
  return out;
}

/** Type IDs in AAF's byte order (the first three fields little-endian), as an Indirect value carries them. */
const RATIONAL_TYPE = [0x00, 0x01, 0x01, 0x03, 0x00, 0x00, 0x00, 0x00, 0x06, 0x0e, 0x2b, 0x34, 0x01, 0x04, 0x01, 0x01];
const STRING_TYPE = [0x00, 0x02, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x06, 0x0e, 0x2b, 0x34, 0x01, 0x04, 0x01, 0x01];

function indirect(type: number[], value: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + type.length + value.length);
  out[0] = 0x4c;
  out.set(type, 1);
  out.set(value, 1 + type.length);
  return out;
}

export function indirectRational(value: Rational): Uint8Array {
  return indirect(RATIONAL_TYPE, rational(value));
}

export function indirectString(value: string): Uint8Array {
  return indirect(STRING_TYPE, string(value));
}

/** An AUID ("72559a80-24d7-11d3-8a50-0050040ef7d2") in AAF's byte order, as a weak reference to a definition holds it. */
export function auidBytes(auid: string): Uint8Array {
  const hex = auid.replace(/-/g, "");
  const bytes = Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
  return Uint8Array.from([bytes[3], bytes[2], bytes[1], bytes[0], bytes[5], bytes[4], bytes[7], bytes[6], ...bytes.subarray(8)]);
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * num/den (integers, den > 0) as an AAF Rational: in lowest terms, or — where
 * those don't fit 32 bits — the nearest fraction that does (continued
 * fractions; beyond 2³¹ − 1, that).
 */
export function aafRational(num: number, den: number): Rational {
  const g = gcd(Math.abs(num), den) || 1;
  let n = num / g;
  let d = den / g;
  if (Math.abs(n) <= INT32_MAX && d <= INT32_MAX) return { num: n, den: d };
  const sign = Math.sign(n);
  let x = Math.abs(n) / d;
  if (x >= INT32_MAX) return { num: sign * INT32_MAX, den: 1 };
  let [p0, q0, p1, q1] = [0, 1, 1, 0];
  for (let i = 0; i < 64; i++) {
    const a = Math.floor(x);
    const [p2, q2] = [a * p1 + p0, a * q1 + q0];
    if (p2 > INT32_MAX || q2 > INT32_MAX) break;
    [p0, q0, p1, q1] = [p1, q1, p2, q2];
    if (x === a) break;
    x = 1 / (x - a);
  }
  n = sign * p1;
  d = q1;
  return { num: n, den: d };
}
