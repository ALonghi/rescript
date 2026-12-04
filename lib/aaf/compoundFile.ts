/**
 * A compound file (MS-CFB) as the `cfb` library writes it, its sector tables
 * corrected: the library fills the last FAT sector's entries past the end of
 * the file with ENDOFCHAIN, and the mini FAT's past the end of the mini
 * stream. MS-CFB 2.3 has those free: "the entries that cover past
 * end-of-file MUST be marked with FREESECT", since a reader takes the file's
 * size from the last FAT entry that isn't (and the mini stream's from the
 * mini FAT's, as pyaaf2 does) — so a strict reader takes the file, or its mini
 * stream, for longer than it is.
 */

const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
/** DIFAT entries in the header. */
const HEADER_DIFAT = 109;

/** `bytes` (a compound file) with every FAT and mini FAT entry past what it covers marked FREESECT, in place. */
export function freeUnusedSectors<T extends Uint8Array>(bytes: T): T {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const sectorSize = 1 << view.getUint16(0x1e, true);
  const miniSectorSize = 1 << view.getUint16(0x20, true);
  const perSector = sectorSize / 4;
  const offsetOf = (sector: number) => (sector + 1) * sectorSize;

  // The FAT's sectors: the header's DIFAT, then each DIFAT sector's (its last entry the next DIFAT sector).
  const fatCount = u32(0x2c);
  const fatSectors: number[] = [];
  for (let i = 0; i < Math.min(HEADER_DIFAT, fatCount); i++) fatSectors.push(u32(0x4c + 4 * i));
  for (let difat = u32(0x44), n = 0; fatSectors.length < fatCount && n < u32(0x48); n++) {
    for (let i = 0; i < perSector - 1 && fatSectors.length < fatCount; i++) fatSectors.push(u32(offsetOf(difat) + 4 * i));
    difat = u32(offsetOf(difat) + 4 * (perSector - 1));
  }
  const fatEntry = (index: number) => offsetOf(fatSectors[Math.floor(index / perSector)]) + 4 * (index % perSector);

  const fileSectors = Math.floor(bytes.byteLength / sectorSize) - 1;
  for (let index = fileSectors; index < fatSectors.length * perSector; index++) view.setUint32(fatEntry(index), FREESECT, true);

  // The mini FAT: as many entries in use as the mini stream (the root directory entry's stream) has sectors.
  const root = offsetOf(u32(0x30));
  const miniSectors = Math.ceil(u32(root + 0x78) / miniSectorSize);
  let index = 0;
  for (let sector = u32(0x3c), n = 0; sector < ENDOFCHAIN && n < u32(0x40); n++) {
    for (let i = 0; i < perSector; i++, index++) {
      if (index >= miniSectors) view.setUint32(offsetOf(sector) + 4 * i, FREESECT, true);
    }
    sector = u32(fatEntry(sector));
  }
  return bytes;
}
