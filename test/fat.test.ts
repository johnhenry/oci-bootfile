import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "./helpers/expect.ts";
import { BootfileError } from "../src/errors.ts";
import { chooseGeometry, chooseVolumeSectors, fatDir, fatFile, planFat, shortAlias } from "../src/fat.ts";
import type { FatDirNode, FatLayout, FatNode, FatOptions } from "../src/fat.ts";
import { MIB } from "../src/gpt.ts";
import { segmentLength } from "../src/segments.ts";
import { pattern, tempDir } from "./helpers/fixtures.ts";
import { readFatRef } from "./helpers/readers.ts";

const opts = (totalSectors: number): FatOptions => ({ totalSectors, hiddenSectors: 2048, volumeId: 0x1234abcd, label: "BOOTFILE", timestamp: 1704067200 });
const sectors = (mib: number): number => (mib * MIB) / 512;

/** The volume's bytes (the segments of a layout whose data is all in memory). */
function bytesOf(l: FatLayout): Uint8Array {
  let n = 0;
  for (const s of l.segments) n += segmentLength(s);
  const out = new Uint8Array(n);
  let o = 0;
  for (const s of l.segments) {
    if (s.kind === "bytes") out.set(s.data, o);
    else if (s.kind === "source") throw new Error("a source in a test volume");
    o += segmentLength(s);
  }
  return out;
}

const tree = (entries: Record<string, FatNode | Uint8Array>): FatDirNode => fatDir(Object.entries(entries).map(([k, v]) => [k, v instanceof Uint8Array ? fatFile(v) : v] as [string, FatNode]));

// the specification's rule, written out from the BPB alone (no use of the writer's functions)
function bpbType(first: Uint8Array): { type: string; clusters: number; spc: number } {
  const w = (at: number): number => first[at]! | (first[at + 1]! << 8);
  const d = (at: number): number => (w(at) | (w(at + 2) << 16)) >>> 0;
  const rsvd = w(14);
  const root = Math.floor((w(17) * 32 + 511) / 512);
  const fatSz = w(22) !== 0 ? w(22) : d(36);
  const tot = w(19) !== 0 ? w(19) : d(32);
  const clusters = Math.floor((tot - (rsvd + first[16]! * fatSz + root)) / first[13]!);
  return { type: clusters < 4085 ? "FAT12" : clusters < 65525 ? "FAT16" : "FAT32", clusters, spc: first[13]! };
}
const firstSector = (l: FatLayout): Uint8Array => (l.segments[0] as { data: Uint8Array }).data.subarray(0, 512);

describe("FAT writer: a volume the independent reader accepts", () => {
  const files = {
    EFI: fatDir([["BOOT", fatDir([["BOOTX64.EFI", fatFile(pattern(5000, 1))]])]]),
    "vmlinuz": pattern(70_000, 2),
    "initrd.img": pattern(1_234_567, 3),
    loader: fatDir([["loader.conf", fatFile(new TextEncoder().encode("default bootfile.conf\ntimeout 0\n"))], ["entries", fatDir([["bootfile.conf", fatFile(new TextEncoder().encode("title x\n"))]])]]),
    "empty": new Uint8Array(0),
  };

  for (const [mib, want] of [[16, "FAT16"], [20, "FAT16"], [34, "FAT32"], [40, "FAT32"], [64, "FAT32"]] as const) {
    it(`${mib} MiB: ${want}; every name, size and byte is read back, the chains are contiguous and both FATs, the FSInfo and the backup boot sector agree`, () => {
      const l = planFat(tree(files), opts(sectors(mib)));
      const v = bytesOf(l);
      expect(v.length).toBe(mib * MIB);
      const r = readFatRef(v);
      expect(r.type).toBe(want);
      expect(l.type).toBe(want);
      expect([...r.files.keys()].sort()).toEqual(["EFI/BOOT/BOOTX64.EFI", "empty", "initrd.img", "loader/entries/bootfile.conf", "loader/loader.conf", "vmlinuz"]);
      expect(Buffer.compare(r.files.get("initrd.img")!.data, files["initrd.img"])).toBe(0);
      expect(Buffer.compare(r.files.get("vmlinuz")!.data, files["vmlinuz"])).toBe(0);
      expect(r.files.get("EFI/BOOT/BOOTX64.EFI")!.data.length).toBe(5000);
      expect(new TextDecoder().decode(r.files.get("loader/loader.conf")!.data)).toBe("default bootfile.conf\ntimeout 0\n");
      expect(r.files.get("empty")!.first).toBe(0);
      expect([...r.dirs.keys()].sort()).toEqual(["EFI", "EFI/BOOT", "loader", "loader/entries"]);
      expect(r.volumeId).toBe(0x1234abcd);
      expect(r.label).toBe("BOOTFILE");
      expect(r.hidden).toBe(2048);
      expect(r.freeClusters).toBe(l.clusters - l.usedClusters);
    });
  }

  it("a file of 0 bytes, one exactly on a cluster boundary, one byte over and one byte under: the right number of clusters, the tail of the last cluster zero", () => {
    const l0 = planFat(tree({ a: new Uint8Array(0) }), opts(sectors(40)));
    const cb = l0.clusterBytes;
    const sizes = [0, 1, cb - 1, cb, cb + 1, 2 * cb, 3 * cb + 7];
    const t = tree(Object.fromEntries(sizes.map((s, i) => [`f${i}.bin`, pattern(s, 10 + i)])));
    for (const mib of [16, 40]) {
      const l = planFat(t, opts(sectors(mib)));
      const v = bytesOf(l);
      const r = readFatRef(v);
      const cbytes = l.clusterBytes;
      sizes.forEach((s, i) => {
        const f = r.files.get(`f${i}.bin`)!;
        expect(Buffer.compare(f.data, pattern(s, 10 + i)), `size ${s}`).toBe(0);
        const info = l.files.find((x) => x.path === `f${i}.bin`)!;
        expect(info.size).toBe(s);
        if (s > 0) {
          // the bytes after the file in its last cluster are zero
          const startByte = (l.dataStartSector * 512) + (info.firstCluster - 2) * cbytes;
          const end = startByte + Math.ceil(s / cbytes) * cbytes;
          expect(v.subarray(startByte + s, end).every((x) => x === 0)).toBe(true);
        } else expect(info.firstCluster).toBe(0);
      });
      // a file of exactly one cluster uses exactly one
      const exact = l.files.find((x) => x.path === "f3.bin")!;
      const next = l.files.find((x) => x.path === "f4.bin")!;
      expect(next.firstCluster - exact.firstCluster).toBe(1);
    }
  });

  it("the directory entries are as the specification lays them out (raw bytes: the 8.3 entry of BOOTX64.EFI, '.' and '..', the times)", () => {
    const l = planFat(tree({ EFI: fatDir([["BOOT", fatDir([["BOOTX64.EFI", fatFile(pattern(10))]])]]) }), opts(sectors(40)));
    const v = bytesOf(l);
    const cb = l.clusterBytes;
    const at = (c: number): number => l.dataStartSector * 512 + (c - 2) * cb;
    const root = at(2);
    // root: the volume label entry (attribute 0x08, no cluster, no size), then one entry "EFI" (an exact 8.3 name: no long-name entry before it).
    // fsck.fat (dosfstools) reports a label that is only in the boot sector, which is how this entry came to be written.
    expect(new TextDecoder().decode(v.subarray(root, root + 11))).toBe("BOOTFILE   ");
    expect([v[root + 11], v[root + 26], v[root + 27], v[root + 28]]).toEqual([0x08, 0, 0, 0]);
    expect(new TextDecoder().decode(v.subarray(root + 32, root + 43))).toBe("EFI        ");
    expect(v[root + 32 + 11]).toBe(0x10);
    expect(v[root + 64]).toBe(0); // the end of the directory
    const efi = v[root + 32 + 26]! | (v[root + 32 + 27]! << 8);
    const dir = at(efi);
    expect(new TextDecoder().decode(v.subarray(dir, dir + 11))).toBe(".          ");
    expect(new TextDecoder().decode(v.subarray(dir + 32, dir + 43))).toBe("..         ");
    expect(v[dir + 32 + 26]! | (v[dir + 32 + 27]! << 8)).toBe(0); // ".." of a directory directly under the root is 0, not the root's cluster 2
    // 2024-01-01 00:00:00: date = (44 << 9) | (1 << 5) | 1, time 0
    const date = v[root + 32 + 24]! | (v[root + 32 + 25]! << 8);
    expect(date).toBe((44 << 9) | (1 << 5) | 1);
    expect(v[root + 32 + 22]! | (v[root + 32 + 23]! << 8)).toBe(0);
    // the boot sector: jump, OEM name, signature
    expect([v[0], v[2]]).toEqual([0xeb, 0x90]);
    expect(new TextDecoder().decode(v.subarray(3, 11))).toBe("MSWIN4.1");
  });

  it("the volume label is an entry of the root directory as well as a field of the boot sector, on FAT16 and FAT32; with no label there is neither", () => {
    for (const mib of [20, 40]) {
      const l = planFat(tree({ a: pattern(5) }), opts(sectors(mib)));
      const r = readFatRef(bytesOf(l));
      expect([l.type, r.label]).toEqual([mib === 20 ? "FAT16" : "FAT32", "BOOTFILE"]); // the reader checks that the entry and the boot sector agree
    }
    const bare = planFat(tree({ A: pattern(5) }), { ...opts(sectors(20)), label: "" });
    expect(readFatRef(bytesOf(bare)).label).toBe("NO NAME");
    const v = bytesOf(bare);
    expect(new TextDecoder().decode(v.subarray(bare.dataStartSector * 512 - bare.rootDirSectors * 512, bare.dataStartSector * 512 - bare.rootDirSectors * 512 + 11))).toBe("A          "); // the first entry of the root is the file: no label entry
  });

  it("is deterministic: the same tree and options give the same bytes", () => {
    const a = bytesOf(planFat(tree(files), opts(sectors(34))));
    const b = bytesOf(planFat(tree({ ...files }), opts(sectors(34))));
    expect(Buffer.compare(a, b)).toBe(0);
    const c = bytesOf(planFat(tree(files), { ...opts(sectors(34)), timestamp: 1704067202 }));
    expect(Buffer.compare(a, c)).not.toBe(0); // the time is the only thing that differs, so it is the time that is written
  });
});

describe("FAT writer: names", () => {
  const alias = (n: string, taken: string[] = []): [string, boolean] => {
    const a = shortAlias(n, new Set(taken));
    return [new TextDecoder().decode(a.short), a.lfn];
  };

  it("an exact upper case 8.3 name is stored as it is with no long-name entry; anything else gets a long name and a generated unique alias", () => {
    expect(alias("BOOTX64.EFI")).toEqual(["BOOTX64 EFI", false]);
    expect(alias("EFI")).toEqual(["EFI        ", false]);
    expect(alias("vmlinuz")).toEqual(["VMLINUZ    ", true]); // upper case fits, but the name as written is lower case
    expect(alias("loader.conf")).toEqual(["LOADER~1CON", true]); // a four letter extension
    expect(alias("loader.conf", ["LOADER~1.CON"])).toEqual(["LOADER~2CON", true]);
    expect(alias("Long File Name.txt")).toEqual(["LONGFI~1TXT", true]);
    expect(alias("a.b.c")).toEqual(["AB~1    C  ", true]);
    expect(alias("ünï.txt")[0]).toBe("_N_~1   TXT");
    expect(alias("BOOTX64.EFI", ["BOOTX64.EFI"])[1]).toBe(true); // taken by another file's alias: it is stored long, with a ~N alias
  });

  it("long names of 13, 26, 27 and 255 characters, spaces and non-ASCII letters round-trip with their checksums (the reader checks every one)", () => {
    const names = ["a".repeat(13), "b".repeat(26), "c".repeat(27), "d".repeat(255), "with space.txt", "Ünïcode ∂ file.bin", "x.y.z.tar.gz", "MiXeD.CaSe"];
    const t = tree(Object.fromEntries(names.map((n, i) => [n, pattern(100 + i, i)])));
    const r = readFatRef(bytesOf(planFat(t, opts(sectors(34)))));
    expect([...r.files.keys()].sort()).toEqual([...names].sort());
  });

  it("refuses names FAT cannot store, case-only duplicates and too many entries, in words", () => {
    const code = (n: string): string => {
      try { planFat(tree({ [n]: pattern(1) }), opts(sectors(34))); } catch (e) { return (e as BootfileError).code; }
      return "ok";
    };
    for (const bad of ["a:b", "a*b", "what?", 'q"q', "a<b", "a|b", "back\\slash", "tab\tname", "trailing.", "trailing ", "x".repeat(256), ".", ".."]) expect(code(bad), bad).toBe("fat_bad_name");
    expect(code("x".repeat(255))).toBe("ok");
    expect(() => planFat(tree({ Readme: pattern(1), README: pattern(1) }), opts(sectors(34)))).toThrow(/differ only in case/);
    expect(() => planFat(fatDir([["a", fatFile(pattern(1))]]), { ...opts(sectors(34)), label: "lower case ok?no*" })).toThrow(/volume label/);
    // a FAT16 root holds 512 entries
    const many = Object.fromEntries(Array.from({ length: 513 }, (_, i) => [`F${i}`, pattern(1)]));
    expect(() => planFat(tree(many), opts(sectors(16)))).toThrow(/FAT16 root directory has 512/);
    expect(() => planFat(tree(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`F${i}`, pattern(1)]))), opts(sectors(16)))).not.toThrow();
  });
});

describe("FAT writer: FAT16 and FAT32 by the specification's cluster counts", () => {
  it("the type follows the count in every size from 2 MiB to 600 MiB: FAT32 whenever it can be (65525 clusters or more), else FAT16 with 4085 to 65524; the label string agrees", () => {
    for (const ts of [...Array.from({ length: 60 }, (_, i) => 60000 + i * 160 + 7), sectors(8), sectors(16), sectors(32), sectors(33), sectors(64), sectors(100), sectors(255), sectors(256), sectors(257), sectors(600)]) {
      const l = planFat(fatDir([["a", fatFile(new Uint8Array(1))]]), opts(ts));
      const b = bpbType(firstSector(l));
      expect(b.type, `${ts} sectors`).toBe(l.type);
      expect(b.clusters).toBe(l.clusters);
      if (l.type === "FAT32") expect(l.clusters).toBeGreaterThanOrEqual(65525);
      else { expect(l.clusters).toBeLessThanOrEqual(65524); expect(l.clusters).toBeGreaterThanOrEqual(4085); }
    }
  });

  it("the boundary: the smallest volume that can be FAT32 (65525 clusters of one sector) is FAT32, one sector less is FAT16 with 65524 or fewer", () => {
    // the first size whose FAT32 geometry (1 sector per cluster, 32 reserved sectors, FATs sized the specification's way) has 65525 clusters, found without the writer
    const clustersOf32 = (ts: number): number => {
      const fatSz = Math.ceil((ts - 32) / ((256 + 2) / 2));
      return ts - 32 - 2 * fatSz;
    };
    let ts = 60000;
    while (clustersOf32(ts) < 65525) ts++;
    const at = chooseGeometry(ts);
    expect([at.type, at.spc, at.clusters]).toEqual(["FAT32", 1, clustersOf32(ts)]);
    const below = chooseGeometry(ts - 1);
    expect(below.type).toBe("FAT16");
    expect(below.clusters).toBeLessThanOrEqual(65524);
    // and the volume is readable as such at both sizes (rounded to the sector counts: these are not mebibyte sizes, as a partition inside the writer's own volume is)
    for (const n of [ts, ts - 1]) {
      const l = planFat(fatDir([["a", fatFile(pattern(3000))]]), opts(n));
      expect(readFatRef(bytesOf(l)).type).toBe(n === ts ? "FAT32" : "FAT16");
    }
  });

  it("cluster sizes: FAT32 volumes use 1 KiB... 4 KiB clusters as the size grows; a FAT16 volume's clusters never make it exceed 65524", () => {
    expect(chooseGeometry(sectors(34)).spc).toBe(1);
    expect(chooseGeometry(sectors(100)).spc).toBe(2);
    expect(chooseGeometry(sectors(200)).spc).toBe(4);
    expect(chooseGeometry(sectors(300)).spc).toBe(8);
    expect(chooseGeometry(sectors(8000)).spc).toBe(8);
    expect(() => chooseGeometry(sectors(1))).toThrow(/FAT12|only \d+ clusters/);
  });

  it("a volume that is too small, or whose contents do not fit, is refused in words", () => {
    expect(() => planFat(fatDir(), opts(sectors(1)))).toThrow(/FAT12/);
    expect(() => planFat(tree({ big: pattern(5 * MIB) }), opts(sectors(4)))).toThrow(/need \d+ clusters/);
    const e = (() => { try { planFat(tree({ big: pattern(5 * MIB) }), opts(sectors(4))); } catch (x) { return x as BootfileError; } })();
    expect(e?.code).toBe("fat_no_room");
    // a file of 4 GiB (declared only: nothing is allocated)
    const huge = fatDir([["h", fatFile({ size: 0x100000000, open: () => [], label: "h" })]]);
    expect(() => planFat(huge, opts(sectors(40)))).toThrow(/32 bits, so a file of 4 GiB or more cannot be on the partition/);
    expect(() => planFat(fatDir([["a", fatFile(new Uint8Array(1))]]), { ...opts(sectors(40)), timestamp: 100 })).toThrow(/1980 to 2107/);
  });

  it("chooseVolumeSectors: the smallest whole number of mebibytes that holds the contents and the slack, and not one less", () => {
    const t = tree({ a: pattern(5 * MIB, 1), b: pattern(3 * MIB + 17, 2) });
    for (const slack of [0, 1 * MIB, 8 * MIB]) {
      const o = { hiddenSectors: 2048, volumeId: 1, label: "X", timestamp: 1704067200 };
      const n = chooseVolumeSectors(t, o, slack, 2048, 2048);
      const l = planFat(t, { ...o, totalSectors: n });
      expect((l.clusters - l.usedClusters) * l.clusterBytes).toBeGreaterThanOrEqual(slack);
      expect(n % 2048).toBe(0);
      if (n > 2048) {
        let smaller: FatLayout | undefined;
        try { smaller = planFat(t, { ...o, totalSectors: n - 2048 }); } catch { /* does not fit: right */ }
        if (smaller) expect((smaller.clusters - smaller.usedClusters) * smaller.clusterBytes).toBeLessThan(slack);
      }
    }
  });
});

// `fsck_msdos -n` is the system's own check of a FAT volume (macOS). It is run on a file in a temporary directory, read only (-n answers no to every repair).
const fsck = process.platform === "darwin" && spawnSync("/usr/bin/which", ["fsck_msdos"]).status === 0 ? spawnSync("/usr/bin/which", ["fsck_msdos"], { encoding: "utf8" }).stdout.trim() : "";
describe.runIf(fsck !== "")("FAT writer against the system's fsck_msdos (macOS)", () => {
  for (const [mib, type] of [[16, "FAT16"], [34, "FAT32"], [100, "FAT32"]] as const) {
    it(`a ${mib} MiB ${type} volume with long names, nested directories, an empty file and a cluster-sized file is clean`, () => {
      const l0 = planFat(fatDir([["a", fatFile(new Uint8Array(1))]]), opts(sectors(mib)));
      const t = tree({
        EFI: fatDir([["BOOT", fatDir([["BOOTX64.EFI", fatFile(pattern(5000, 1))]])]]),
        "vmlinuz": pattern(70_000, 2),
        "initrd.img": pattern(1_234_567, 3),
        loader: fatDir([["loader.conf", fatFile(pattern(30, 5))], ["entries", fatDir([["bootfile.conf", fatFile(pattern(300, 6))]])]]),
        "empty": new Uint8Array(0),
        "exactly one cluster": pattern(l0.clusterBytes, 7),
        "a name that needs several long name entries .txt": pattern(10, 8),
      });
      const l = planFat(t, opts(sectors(mib)));
      expect(l.type).toBe(type);
      const dir = tempDir("bootfile-test-");
      const p = join(dir, "esp.img");
      writeFileSync(p, bytesOf(l));
      const r = spawnSync(fsck, ["-n", p], { encoding: "utf8" });
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status, out).toBe(0);
      expect(out).toContain("Phase 3 - Checking for Orphan Clusters"); // it got to the last phase: directories and chains were read
      expect(out).not.toMatch(/\b(bad|invalid|illegal|cross|loop|lost|orphan[^\s]* (?:chain|cluster)s? \d|corrupt|unterminated|FIXED|MODIFIED)\b/i);
      const free = /(\d+) files, (\d+) KiB free \((\d+) clusters\)/.exec(out)!;
      expect(Number(free[3])).toBe(l.clusters - l.usedClusters); // its count of free clusters is ours
      // a negative control: the same volume with one link of a chain pointed at the wrong cluster is NOT accepted, so the check above can fail
      const bad = bytesOf(l);
      const fileInfo = l.files.find((f) => f.path === "initrd.img")!;
      const entry = l.reservedSectors * 512 + (l.type === "FAT32" ? 4 : 2) * (fileInfo.firstCluster + 1);
      bad[entry] = 0x02; // the second cluster of the file now says "next is cluster 2" (the root directory)
      bad[entry + 1] = 0;
      if (l.type === "FAT32") { bad[entry + 2] = 0; bad[entry + 3] = 0; }
      writeFileSync(join(dir, "bad.img"), bad);
      const rb = spawnSync(fsck, ["-n", join(dir, "bad.img")], { encoding: "utf8" });
      expect(rb.status, `${rb.stdout}${rb.stderr}`).not.toBe(0);
    });
  }
});
