// A GUID Partition Table (UEFI specification, chapter 5) with the EFI System Partition and, optionally, a second partition for data, on a disk of 512-byte sectors.
//
// Layout in sectors (LBA):  0 protective MBR | 1 primary header | 2..33 primary entry array (128 entries of 128 bytes) | 34..2047 empty | 2048.. the partition (1 MiB aligned)
// (then, when there is one, the data partition, also a whole number of MiB) | empty | N-33..N-2 backup entry array | N-1 backup header, N being the number of sectors of the disk. The last 1 MiB of the disk is kept for the backup so the partition end
// is aligned as well. 4096-byte-sector disks (4Kn) are NOT supported: every size here is in 512-byte sectors and a file written for a 4Kn device would put the tables in the wrong places.
//
// Every GUID is written the way the specification stores it: the first three groups little endian, the last two as written. Checksums are CRC-32 (crc32.ts): the header's over its 92 bytes with
// its own checksum field as zero, the entry array's over all 128 x 128 bytes (also the empty ones).
import { BootfileError } from "./errors.ts";
import { crc32 } from "./crc32.ts";

export const SECTOR = 512;
export const MIB = 1024 * 1024;
/** First sector of the partition: 1 MiB. */
export const FIRST_LBA = 2048;
export const ENTRY_COUNT = 128;
export const ENTRY_SIZE = 128;
export const ENTRY_ARRAY_SECTORS = (ENTRY_COUNT * ENTRY_SIZE) / SECTOR; // 32
/** Sectors kept at the end of the disk for the backup array and header (1 MiB). */
export const TAIL_SECTORS = 2048;
/** The EFI System Partition type: C12A7328-F81F-11D2-BA4B-00A0C93EC93B. */
export const ESP_TYPE_GUID = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b";
/** The data partition's type: "Linux filesystem data", 0FC63DAF-8483-4772-8E79-3D69D8477DE4 (the type every Linux tool expects for a file system of its own). */
export const LINUX_DATA_TYPE_GUID = "0fc63daf-8483-4772-8e79-3d69d8477de4";
/** The name (the GPT's PARTLABEL, which the kernel shows as PARTNAME in sysfs) by which the init finds the data partition. */
export const DATA_PARTITION_NAME = "bootfile-data";

/** "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" to the 16 bytes of the on-disk (mixed endian) form. */
export function guidBytes(guid: string): Uint8Array {
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(guid)) {
    throw new BootfileError("bad_guid", `"${guid}" is not a GUID; write it as 8-4-4-4-12 hexadecimal digits, for example c12a7328-f81f-11d2-ba4b-00a0c93ec93b.`);
  }
  const h = guid.replace(/-/g, "");
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i++) b[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  const out = new Uint8Array(16);
  out[0] = b[3]!; out[1] = b[2]!; out[2] = b[1]!; out[3] = b[0]!;
  out[4] = b[5]!; out[5] = b[4]!;
  out[6] = b[7]!; out[7] = b[6]!;
  out.set(b.subarray(8), 8);
  return out;
}

/** The text form of 16 bytes of a name-based GUID (version 5 style bits set), taken from the start of a hash. */
export function guidFromHash(hash: Uint8Array): string {
  const b = hash.slice(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface GptOptions {
  /** Size of the partition in sectors; a multiple of 2048 (1 MiB). */
  partitionSectors: number;
  diskGuid: string;
  partitionGuid: string;
  /** The partition's name (up to 36 UTF-16 units). */
  name?: string;
  /** A second partition right after the first: its size in sectors (a multiple of 2048), its GUID and its name (default `DATA_PARTITION_NAME`). Its type is `LINUX_DATA_TYPE_GUID`. */
  data?: { sectors: number; guid: string; name?: string };
}

export interface GptLayout {
  /** Sectors of the whole disk. */
  totalSectors: number;
  /** LBA of the first and last sector of the partition. */
  firstLba: number;
  lastLba: number;
  /** The same for the data partition, when there is one. */
  dataFirstLba?: number;
  dataLastLba?: number;
  /** LBA of the first and last usable sector (the partition fits between). */
  firstUsable: number;
  lastUsable: number;
  /** Everything before the partition: sectors 0 to 2047 (1 MiB). */
  head: Uint8Array;
  /** Everything after the partition: 2048 sectors, with the backup array and header at the end. */
  tail: Uint8Array;
}

export function gptTotalSectors(partitionSectors: number): number {
  return FIRST_LBA + partitionSectors + TAIL_SECTORS;
}

function putU32(b: Uint8Array, at: number, v: number): void {
  b[at] = v & 255; b[at + 1] = (v >>> 8) & 255; b[at + 2] = (v >>> 16) & 255; b[at + 3] = (v >>> 24) & 255;
}
function putU64(b: Uint8Array, at: number, v: number): void {
  putU32(b, at, v % 0x100000000);
  putU32(b, at + 4, Math.floor(v / 0x100000000));
}

function buildHeader(my: number, alt: number, firstUsable: number, lastUsable: number, diskGuid: Uint8Array, entriesLba: number, entriesCrc: number): Uint8Array {
  const h = new Uint8Array(92);
  h.set([0x45, 0x46, 0x49, 0x20, 0x50, 0x41, 0x52, 0x54], 0); // "EFI PART"
  putU32(h, 8, 0x00010000); // revision 1.0
  putU32(h, 12, 92);
  // 16..19 header CRC, filled below; 20..23 reserved
  putU64(h, 24, my);
  putU64(h, 32, alt);
  putU64(h, 40, firstUsable);
  putU64(h, 48, lastUsable);
  h.set(diskGuid, 56);
  putU64(h, 72, entriesLba);
  putU32(h, 80, ENTRY_COUNT);
  putU32(h, 84, ENTRY_SIZE);
  putU32(h, 88, entriesCrc);
  putU32(h, 16, crc32(h)); // computed with the field still zero
  return h;
}

/** The protective MBR, the GPT headers and the entry arrays for a disk with one ESP and optionally a data partition. */
export function buildGpt(o: GptOptions): GptLayout {
  if (!Number.isInteger(o.partitionSectors) || o.partitionSectors <= 0 || o.partitionSectors % FIRST_LBA !== 0) {
    throw new BootfileError("gpt_alignment", `the partition is ${o.partitionSectors} sectors; it must be a whole number of mebibytes (a multiple of ${FIRST_LBA} sectors of ${SECTOR} bytes) so that it starts and ends on a 1 MiB boundary.`);
  }
  const d = o.data;
  if (d && (!Number.isInteger(d.sectors) || d.sectors <= 0 || d.sectors % FIRST_LBA !== 0)) {
    throw new BootfileError("gpt_alignment", `the data partition is ${d.sectors} sectors; it must be a whole number of mebibytes (a multiple of ${FIRST_LBA} sectors of ${SECTOR} bytes).`);
  }
  const total = gptTotalSectors(o.partitionSectors + (d?.sectors ?? 0));
  const firstLba = FIRST_LBA;
  const lastLba = FIRST_LBA + o.partitionSectors - 1;
  const firstUsable = 2 + ENTRY_ARRAY_SECTORS; // 34
  const lastUsable = total - 1 - ENTRY_ARRAY_SECTORS - 1; // total - 34
  const name = o.name ?? "EFI System Partition";
  if (name.length > 36) throw new BootfileError("gpt_name", `the partition name "${name}" is longer than the 36 characters a GPT entry holds.`);

  const entries = new Uint8Array(ENTRY_COUNT * ENTRY_SIZE);
  const putEntry = (n: number, type: string, guid: string, first: number, last: number, label: string): void => {
    const at = n * ENTRY_SIZE;
    entries.set(guidBytes(type), at);
    entries.set(guidBytes(guid), at + 16);
    putU64(entries, at + 32, first);
    putU64(entries, at + 40, last);
    putU64(entries, at + 48, 0); // attributes: none (not "required", not "no block IO protocol")
    for (let i = 0; i < label.length; i++) {
      const c = label.charCodeAt(i);
      entries[at + 56 + i * 2] = c & 255;
      entries[at + 57 + i * 2] = c >>> 8;
    }
  };
  putEntry(0, ESP_TYPE_GUID, o.partitionGuid, firstLba, lastLba, name);
  let dataFirstLba: number | undefined;
  let dataLastLba: number | undefined;
  if (d) {
    const dname = d.name ?? DATA_PARTITION_NAME;
    if (dname.length > 36) throw new BootfileError("gpt_name", `the partition name "${dname}" is longer than the 36 characters a GPT entry holds.`);
    dataFirstLba = lastLba + 1;
    dataLastLba = dataFirstLba + d.sectors - 1;
    putEntry(1, LINUX_DATA_TYPE_GUID, d.guid, dataFirstLba, dataLastLba, dname);
  }
  const entriesCrc = crc32(entries);
  const disk = guidBytes(o.diskGuid);

  const primary = buildHeader(1, total - 1, firstUsable, lastUsable, disk, 2, entriesCrc);
  const backupEntriesLba = total - 1 - ENTRY_ARRAY_SECTORS;
  const backup = buildHeader(total - 1, 1, firstUsable, lastUsable, disk, backupEntriesLba, entriesCrc);

  // protective MBR: one partition of type 0xEE covering the disk (as much as 32 bits hold), then the 0x55AA signature
  const head = new Uint8Array(FIRST_LBA * SECTOR);
  const p = 446;
  head[p] = 0x00; // not bootable
  head.set([0x00, 0x02, 0x00], p + 1); // CHS of LBA 1
  head[p + 4] = 0xee;
  head.set([0xff, 0xff, 0xff], p + 5);
  putU32(head, p + 8, 1);
  putU32(head, p + 12, total - 1 > 0xffffffff ? 0xffffffff : total - 1);
  head[510] = 0x55;
  head[511] = 0xaa;
  head.set(primary, SECTOR);
  head.set(entries, 2 * SECTOR);

  const tail = new Uint8Array(TAIL_SECTORS * SECTOR);
  tail.set(entries, (TAIL_SECTORS - 1 - ENTRY_ARRAY_SECTORS) * SECTOR);
  tail.set(backup, (TAIL_SECTORS - 1) * SECTOR);
  return { totalSectors: total, firstLba, lastLba, ...(dataFirstLba !== undefined ? { dataFirstLba, dataLastLba: dataLastLba! } : {}), firstUsable, lastUsable, head, tail };
}
