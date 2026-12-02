import { describe, expect, it } from "./helpers/expect.ts";
import { crc32 } from "../src/crc32.ts";
import { BootfileError } from "../src/errors.ts";
import { ESP_TYPE_GUID, FIRST_LBA, SECTOR, buildGpt, gptTotalSectors, guidBytes, guidFromHash } from "../src/gpt.ts";
import { crc32Ref, guidText, readGptRef } from "./helpers/readers.ts";

/** A whole disk with the partition left empty (zeros), for reading the tables back. */
function disk(partitionSectors: number, extra: Partial<Parameters<typeof buildGpt>[0]> = {}): Uint8Array {
  const g = buildGpt({ partitionSectors, diskGuid: "01234567-89ab-cdef-0123-456789abcdef", partitionGuid: "fedcba98-7654-3210-fedc-ba9876543210", ...extra });
  const d = new Uint8Array(g.totalSectors * SECTOR);
  d.set(g.head, 0);
  d.set(g.tail, d.length - g.tail.length);
  return d;
}

describe("CRC-32", () => {
  it("is the IEEE checksum: the standard check value, the empty input, and continuing from an earlier value", () => {
    const t = new TextEncoder().encode("123456789");
    expect(crc32(t)).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(t.subarray(4), crc32(t.subarray(0, 4)))).toBe(0xcbf43926);
    const rnd = new Uint8Array(5000).map((_, i) => (i * 7919 + 13) & 255);
    expect(crc32(rnd)).toBe(crc32Ref(rnd));
  });
});

describe("GPT writer", () => {
  it("writes a table an independent reader accepts: protective MBR, both headers and arrays, every CRC, the backup on the last sector", () => {
    const d = disk(2 * 2048 * 8); // a 16 MiB partition
    const g = readGptRef(d);
    expect(g.totalSectors).toBe(gptTotalSectors(2 * 2048 * 8));
    expect(g.totalSectors * SECTOR).toBe(d.length);
    expect(g.diskGuid).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(g.entries).toHaveLength(1);
    const e = g.entries[0]!;
    expect(e.type).toBe("c12a7328-f81f-11d2-ba4b-00a0c93ec93b"); // the EFI System Partition
    expect(e.unique).toBe("fedcba98-7654-3210-fedc-ba9876543210");
    expect(e.first).toBe(2048); // 1 MiB
    expect(e.last).toBe(2048 + 2 * 2048 * 8 - 1);
    expect((e.last + 1) % 2048).toBe(0); // the end is aligned too
    expect(e.attrs).toBe(0);
    expect(e.name).toBe("EFI System Partition");
    expect(g.firstUsable).toBe(34);
    expect(g.lastUsable).toBe(g.totalSectors - 34);
  });

  it("the type GUID and the mixed-endian storage: the first three groups are little endian, the last two are not", () => {
    expect(ESP_TYPE_GUID).toBe("c12a7328-f81f-11d2-ba4b-00a0c93ec93b");
    expect(Array.from(guidBytes("01234567-89ab-cdef-0123-456789abcdef"))).toEqual([0x67, 0x45, 0x23, 0x01, 0xab, 0x89, 0xef, 0xcd, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef]);
    expect(Array.from(guidBytes(ESP_TYPE_GUID))).toEqual([0x28, 0x73, 0x2a, 0xc1, 0x1f, 0xf8, 0xd2, 0x11, 0xba, 0x4b, 0x00, 0xa0, 0xc9, 0x3e, 0xc9, 0x3b]); // as every tool shows the ESP type on disk
    expect(guidText(guidBytes("01234567-89ab-cdef-0123-456789abcdef"))).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(() => guidBytes("not-a-guid")).toThrow(BootfileError);
    const h = guidFromHash(new Uint8Array(32).fill(0xff));
    expect(h[14]).toBe("5"); // version 5 (name based)
    expect("89ab").toContain(h[19]!); // variant 10xx
  });

  it("the backup header is the LAST sector and points back at the primary; the backup array is the 32 sectors before it", () => {
    const d = disk(2048 * 4);
    const total = d.length / SECTOR;
    const hdr = d.subarray((total - 1) * SECTOR, (total - 1) * SECTOR + 92);
    expect(new TextDecoder().decode(hdr.subarray(0, 8))).toBe("EFI PART");
    const u64 = (b: Uint8Array, at: number): number => b[at]! + b[at + 1]! * 256 + b[at + 2]! * 65536 + b[at + 3]! * 16777216 + (b[at + 4]! + b[at + 5]! * 256) * 4294967296;
    expect(u64(hdr, 24)).toBe(total - 1); // MyLBA
    expect(u64(hdr, 32)).toBe(1); // AlternateLBA
    expect(u64(hdr, 72)).toBe(total - 33); // PartitionEntryLBA
    expect(d.subarray((total - 33) * SECTOR, (total - 1) * SECTOR).slice(0, 16)).toEqual(d.subarray(2 * SECTOR, 2 * SECTOR + 16));
    // and the tail before the backup array is empty
    expect(d.subarray(d.length - 2048 * SECTOR, d.length - 33 * SECTOR).every((x) => x === 0)).toBe(true);
  });

  it("a flipped byte anywhere in a table is found by the reader (it checks the CRCs, so a test that passes means they are right)", () => {
    for (const at of [SECTOR + 40, 2 * SECTOR + 33, 446 + 4, 510]) {
      const d = disk(2048 * 2);
      d[at]! ^= 1;
      expect(() => readGptRef(d), `byte ${at}`).toThrow();
    }
    const d = disk(2048 * 2);
    d[d.length - 1]! ^= 1; // the backup header's own last byte (the end of its reserved area is zero, the CRC covers only 92 bytes)
    expect(() => readGptRef(d)).not.toThrow();
    const e = disk(2048 * 2);
    e[e.length - SECTOR + 20]! ^= 1; // the backup header's reserved field
    expect(() => readGptRef(e)).toThrow();
  });

  it("the partition is 1 MiB aligned at both ends, whatever its size; sizes are in 512-byte sectors", () => {
    for (const mib of [1, 2, 7, 100, 513]) {
      const g = readGptRef(disk(mib * 2048));
      expect(g.entries[0]!.first % 2048).toBe(0);
      expect((g.entries[0]!.last + 1) % 2048).toBe(0);
      expect(g.entries[0]!.last - g.entries[0]!.first + 1).toBe(mib * 2048);
    }
    expect(FIRST_LBA).toBe(2048);
  });

  it("refuses a partition that is not a whole number of mebibytes, a name that is too long, and a bad GUID, in words", () => {
    const opts = { diskGuid: "01234567-89ab-cdef-0123-456789abcdef", partitionGuid: "fedcba98-7654-3210-fedc-ba9876543210" };
    expect(() => buildGpt({ ...opts, partitionSectors: 4097 })).toThrow(/must be a whole number of mebibytes/);
    expect(() => buildGpt({ ...opts, partitionSectors: 0 })).toThrow(BootfileError);
    expect(() => buildGpt({ ...opts, partitionSectors: 2048, name: "x".repeat(37) })).toThrow(/36 characters/);
    expect(() => buildGpt({ ...opts, diskGuid: "zz", partitionSectors: 2048 })).toThrow(/8-4-4-4-12/);
  });

  it("a disk over 2 TiB is covered by a protective MBR of 0xFFFFFFFF sectors (checked on the table alone: nothing of that size is made)", () => {
    const g = buildGpt({ partitionSectors: 2048 * 1024 * 1024 * 2, diskGuid: "01234567-89ab-cdef-0123-456789abcdef", partitionGuid: "fedcba98-7654-3210-fedc-ba9876543210" });
    expect(g.totalSectors).toBeGreaterThan(0xffffffff);
    expect(Array.from(g.head.subarray(446 + 12, 446 + 16))).toEqual([255, 255, 255, 255]);
  });
});
