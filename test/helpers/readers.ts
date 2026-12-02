// Independent readers for the tests of the bootable-file writers. They share NO code with the writers (not even the CRC): each one is a minimal reader written from the formats'
// documents, so a mistake the writer makes in both its tables and its reading of them cannot hide. They check everything they can on the way and throw on the first thing that is wrong.

/** CRC-32, bit by bit (slow and obviously right). */
export function crc32Ref(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of b) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

const le = (b: Uint8Array, at: number, n: number): number => {
  let v = 0;
  for (let i = n - 1; i >= 0; i--) v = v * 256 + b[at + i]!;
  return v;
};
const ascii = (b: Uint8Array, at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n));
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The text of a GUID stored in the GPT's mixed-endian form. */
export function guidText(b: Uint8Array): string {
  const r = (a: number, z: number): string => hex(b.subarray(a, z));
  const rev = (a: number, z: number): string => hex(Uint8Array.from(b.subarray(a, z)).reverse());
  return `${rev(0, 4)}-${rev(4, 6)}-${rev(6, 8)}-${r(8, 10)}-${r(10, 16)}`;
}

export interface GptRef {
  totalSectors: number;
  diskGuid: string;
  firstUsable: number;
  lastUsable: number;
  entries: { type: string; unique: string; first: number; last: number; attrs: number; name: string }[];
}

/** Read and verify the whole table: protective MBR, both headers, both arrays, every checksum, the backup's position. */
export function readGptRef(disk: Uint8Array): GptRef {
  const S = 512;
  const total = disk.length / S;
  if (!Number.isInteger(total)) throw new Error("disk is not a whole number of sectors");
  if (disk[510] !== 0x55 || disk[511] !== 0xaa) throw new Error("MBR signature");
  if (disk[446 + 4] !== 0xee) throw new Error("protective MBR partition type");
  if (le(disk, 446 + 8, 4) !== 1) throw new Error("protective MBR starts at LBA 1");
  if (le(disk, 446 + 12, 4) !== Math.min(total - 1, 0xffffffff)) throw new Error("protective MBR size");
  const readHeader = (lba: number) => {
    const h = disk.slice(lba * S, lba * S + 92);
    if (ascii(h, 0, 8) !== "EFI PART") throw new Error(`signature at LBA ${lba}`);
    if (le(h, 8, 4) !== 0x00010000) throw new Error("revision");
    if (le(h, 12, 4) !== 92) throw new Error("header size");
    const crc = le(h, 16, 4);
    h.fill(0, 16, 20);
    if (crc32Ref(h) !== crc) throw new Error(`header CRC at LBA ${lba}`);
    if (le(h, 20, 4) !== 0) throw new Error("reserved field");
    return { my: le(h, 24, 8), alt: le(h, 32, 8), first: le(h, 40, 8), last: le(h, 48, 8), guid: guidText(h.subarray(56, 72)), arrLba: le(h, 72, 8), n: le(h, 80, 4), sz: le(h, 84, 4), arrCrc: le(h, 88, 4) };
  };
  const p = readHeader(1);
  const b = readHeader(total - 1);
  if (p.my !== 1 || p.alt !== total - 1) throw new Error("primary header positions");
  if (b.my !== total - 1 || b.alt !== 1) throw new Error("backup header positions: it must be on the LAST sector");
  if (p.guid !== b.guid || p.first !== b.first || p.last !== b.last || p.n !== b.n || p.sz !== b.sz || p.arrCrc !== b.arrCrc) throw new Error("headers differ");
  if (p.arrLba !== 2) throw new Error("primary array at LBA 2");
  if (b.arrLba !== total - 1 - (p.n * p.sz) / S) throw new Error("backup array sits just before the backup header");
  if (p.first !== 2 + (p.n * p.sz) / S) throw new Error("first usable LBA");
  if (p.last !== b.arrLba - 1) throw new Error("last usable LBA is the sector before the backup array");
  const arr = (lba: number): Uint8Array => disk.slice(lba * S, lba * S + p.n * p.sz);
  const a1 = arr(p.arrLba);
  const a2 = arr(b.arrLba);
  if (crc32Ref(a1) !== p.arrCrc) throw new Error("primary array CRC");
  if (crc32Ref(a2) !== p.arrCrc) throw new Error("backup array CRC");
  if (hex(a1) !== hex(a2)) throw new Error("arrays differ");
  const entries: GptRef["entries"] = [];
  for (let i = 0; i < p.n; i++) {
    const e = a1.subarray(i * p.sz, (i + 1) * p.sz);
    if (e.subarray(0, 16).every((x) => x === 0)) {
      if (!e.every((x) => x === 0)) throw new Error("an unused entry is not all zero");
      continue;
    }
    let name = "";
    for (let k = 56; k < 128; k += 2) {
      const u = le(e, k, 2);
      if (u === 0) break;
      name += String.fromCharCode(u);
    }
    entries.push({ type: guidText(e.subarray(0, 16)), unique: guidText(e.subarray(16, 32)), first: le(e, 32, 8), last: le(e, 40, 8), attrs: le(e, 48, 8), name });
  }
  for (const e of entries) if (e.first < p.first || e.last > p.last || e.last < e.first) throw new Error("an entry is outside the usable area");
  return { totalSectors: total, diskGuid: p.guid, firstUsable: p.first, lastUsable: p.last, entries };
}

// ---------------------------------------------------------------- FAT

export interface FatRef {
  type: "FAT12" | "FAT16" | "FAT32";
  spc: number;
  clusters: number;
  volumeId: number;
  label: string;
  hidden: number;
  /** Every file by its path (as written in the long name), with its bytes and its first cluster. */
  files: Map<string, { data: Uint8Array; first: number; date: number; time: number }>;
  /** Every directory path (not the root). */
  dirs: Map<string, { first: number }>;
  freeClusters: number;
}

/** Read and verify a FAT volume by the specification's own rules (the type from the cluster count; chains; long names and their checksums; both FATs; FSInfo; the backup boot sector). */
export function readFatRef(v: Uint8Array): FatRef {
  if (v[510] !== 0x55 || v[511] !== 0xaa) throw new Error("boot sector signature");
  const bps = le(v, 11, 2);
  if (bps !== 512) throw new Error("bytes per sector");
  const spc = v[13]!;
  if (spc === 0 || (spc & (spc - 1)) !== 0) throw new Error("sectors per cluster is not a power of two");
  const rsvd = le(v, 14, 2);
  const nfats = v[16]!;
  const rootEnt = le(v, 17, 2);
  const tot16 = le(v, 19, 2);
  const fatSz16 = le(v, 22, 2);
  const tot32 = le(v, 32, 4);
  const fatSz = fatSz16 !== 0 ? fatSz16 : le(v, 36, 4);
  const tot = tot16 !== 0 ? tot16 : tot32;
  if (tot * bps !== v.length) throw new Error(`the volume is ${v.length} bytes but the BPB says ${tot} sectors`);
  if (nfats !== 2) throw new Error("two FATs");
  if (v[21] !== 0xf8) throw new Error("media byte");
  const rootSecs = Math.floor((rootEnt * 32 + bps - 1) / bps);
  const dataSecs = tot - (rsvd + nfats * fatSz + rootSecs);
  const clusters = Math.floor(dataSecs / spc);
  const type = clusters < 4085 ? "FAT12" : clusters < 65525 ? "FAT16" : "FAT32";
  if (type === "FAT12") throw new Error("FAT12");
  // the BPB must agree with the type the count gives
  if (type === "FAT32" && (rootEnt !== 0 || fatSz16 !== 0 || tot16 !== 0)) throw new Error("a FAT32 volume has no root entries, no FATSz16 and no TotSec16");
  if (type === "FAT16" && (rootEnt === 0 || fatSz16 === 0)) throw new Error("a FAT16 volume has a root directory area and FATSz16");
  const o = type === "FAT32" ? 64 : 36;
  if (v[o + 2] !== 0x29) throw new Error("extended boot signature");
  const volumeId = le(v, o + 3, 4);
  const label = ascii(v, o + 7, 11).trimEnd();
  const fsType = ascii(v, o + 18, 8).trimEnd();
  if (fsType !== type) throw new Error(`the label string says ${fsType} but the cluster count says ${type}`);
  const hidden = le(v, 28, 4);
  const fatAt = (i: number): number => (rsvd + i * fatSz) * bps;
  const fatBytes = fatSz * bps;
  if (hex(v.subarray(fatAt(0), fatAt(0) + fatBytes)) !== hex(v.subarray(fatAt(1), fatAt(1) + fatBytes))) throw new Error("the two FATs differ");
  const eBytes = type === "FAT32" ? 4 : 2;
  const fat = (n: number): number => {
    const x = le(v, fatAt(0) + n * eBytes, eBytes);
    return type === "FAT32" ? x & 0x0fffffff : x;
  };
  const eoc = type === "FAT32" ? 0x0ffffff8 : 0xfff8;
  if (fat(0) !== (type === "FAT32" ? 0x0ffffff8 : 0xfff8)) throw new Error("FAT[0] must carry the media byte");
  if (fat(1) < eoc) throw new Error("FAT[1] must be an end-of-chain mark");
  if ((clusters + 2) * eBytes > fatBytes) throw new Error("the FAT is too short for the clusters");
  const dataStart = (rsvd + nfats * fatSz + rootSecs) * bps;
  const clusterAt = (n: number): number => dataStart + (n - 2) * spc * bps;
  const used = new Set<number>();
  const chain = (first: number): number[] => {
    const out: number[] = [];
    let c = first;
    while (c < eoc) {
      if (c < 2 || c > clusters + 1) throw new Error(`cluster ${c} out of range`);
      if (used.has(c)) throw new Error(`cluster ${c} is in two chains`);
      used.add(c);
      out.push(c);
      c = fat(c);
      if (out.length > clusters) throw new Error("a chain does not end");
    }
    return out;
  };
  const readChain = (cl: number[]): Uint8Array => {
    const out = new Uint8Array(cl.length * spc * bps);
    cl.forEach((c, i) => out.set(v.subarray(clusterAt(c), clusterAt(c) + spc * bps), i * spc * bps));
    return out;
  };
  const files: FatRef["files"] = new Map();
  const dirs: FatRef["dirs"] = new Map();
  let rootLabel: string | undefined;
  const walkDir = (bytes: Uint8Array, path: string, selfFirst: number, parentFirst: number, isRoot: boolean): void => {
    let lfn: { units: number[]; sum: number; expect: number } | undefined;
    const seen = new Set<string>();
    for (let at = 0; at + 32 <= bytes.length; at += 32) {
      const e = bytes.subarray(at, at + 32);
      if (e[0] === 0) break;
      if (e[0] === 0xe5) throw new Error("this writer never deletes");
      const attr = e[11]!;
      if (attr === 0x0f) {
        const ord = e[0]!;
        const idx = ord & 0x3f;
        if (ord & 0x40) lfn = { units: new Array(idx * 13).fill(null), sum: e[13]!, expect: idx };
        else if (!lfn || lfn.expect !== idx || lfn.sum !== e[13]!) throw new Error("long name pieces out of order");
        if (e[12] !== 0 || le(e, 26, 2) !== 0) throw new Error("long name entry type/cluster fields");
        const slots = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
        slots.forEach((s, k) => (lfn!.units[(idx - 1) * 13 + k] = le(e, s, 2)));
        lfn.expect = idx - 1;
        continue;
      }
      if (attr === 0x08) {
        // the volume label entry: only in the root, once, with no cluster and no size
        if (!isRoot || rootLabel !== undefined) throw new Error("a volume label entry outside the root, or a second one");
        if (le(e, 26, 2) !== 0 || le(e, 20, 2) !== 0 || le(e, 28, 4) !== 0) throw new Error("a volume label entry has no cluster and no size");
        rootLabel = ascii(e, 0, 11).trimEnd();
        continue;
      }
      const short = ascii(e, 0, 11);
      let name: string;
      if (lfn) {
        if (lfn.expect !== 0) throw new Error("long name incomplete");
        let sum = 0;
        for (let i = 0; i < 11; i++) sum = (((sum & 1) << 7) + (sum >> 1) + e[i]!) & 0xff;
        if (sum !== lfn.sum) throw new Error(`long name checksum ${lfn.sum} != ${sum} for ${short}`);
        const u: number[] = [];
        for (const x of lfn.units) {
          if (x === 0) break;
          u.push(x);
        }
        // everything after the terminator must be 0xFFFF padding
        const term = lfn.units.indexOf(0);
        if (term >= 0 && lfn.units.slice(term + 1).some((x) => x !== 0xffff)) throw new Error("long name padding");
        name = String.fromCharCode(...u);
        lfn = undefined;
      } else {
        const b = short.slice(0, 8).trimEnd();
        const x = short.slice(8).trimEnd();
        name = x ? `${b}.${x}` : b;
        if (short.startsWith(".")) {
          const first = le(e, 20, 2) * 65536 + le(e, 26, 2);
          if (short === ".          ") { if (first !== selfFirst) throw new Error("'.' points at the directory itself"); }
          else if (short === "..         ") { if (first !== parentFirst) throw new Error(`'..' is ${first}, expected ${parentFirst}`); }
          else throw new Error("odd dot entry");
          continue;
        }
      }
      const key = name.toUpperCase();
      if (seen.has(key)) throw new Error(`duplicate name ${name}`);
      seen.add(key);
      const first = (type === "FAT32" ? le(e, 20, 2) * 65536 : 0) + le(e, 26, 2);
      const size = le(e, 28, 4);
      const full = path ? `${path}/${name}` : name;
      if (attr & 0x10) {
        if (size !== 0) throw new Error("a directory has size 0");
        const cl = chain(first);
        dirs.set(full, { first });
        walkDir(readChain(cl), full, first, isRoot ? 0 : selfFirst, false);
      } else {
        if (attr !== 0x20) throw new Error(`file attribute ${attr}`);
        let data: Uint8Array = new Uint8Array(0);
        if (size > 0) {
          const cl = chain(first);
          if (cl.length !== Math.ceil(size / (spc * bps))) throw new Error(`${full}: ${cl.length} clusters for ${size} bytes`);
          if (cl.some((c, i) => i > 0 && c !== cl[i - 1]! + 1)) throw new Error("this writer never fragments");
          data = readChain(cl).subarray(0, size);
        } else if (first !== 0) throw new Error("an empty file has first cluster 0");
        files.set(full, { data: data.slice(), first, date: le(e, 24, 2), time: le(e, 22, 2) });
      }
    }
    if (lfn) throw new Error("long name entries with no short entry");
  };
  if (type === "FAT32") {
    if (le(v, 44, 4) !== 2) throw new Error("root cluster");
    const rootChain = chain(2);
    walkDir(readChain(rootChain), "", 2, 0, true);
    // FSInfo
    const fsi = le(v, 48, 2);
    const f = v.subarray(fsi * bps, (fsi + 1) * bps);
    if (le(f, 0, 4) !== 0x41615252 || le(f, 484, 4) !== 0x61417272 || le(f, 508, 4) !== 0xaa550000) throw new Error("FSInfo signatures");
    let free = 0;
    for (let c = 2; c < clusters + 2; c++) if (fat(c) === 0) free++;
    if (le(f, 488, 4) !== free) throw new Error(`FSInfo free count ${le(f, 488, 4)} != ${free}`);
    const bk = le(v, 50, 2);
    for (let s = 0; s < 3; s++) {
      if (hex(v.subarray(s * bps, (s + 1) * bps)) !== hex(v.subarray((bk + s) * bps, (bk + s + 1) * bps))) throw new Error(`backup boot sector ${s}`);
    }
  } else {
    walkDir(v.subarray((rsvd + nfats * fatSz) * bps, (rsvd + nfats * fatSz) * bps + rootEnt * 32), "", 0, 0, true);
  }
  // the label of the boot sector is the label entry of the root directory, or "NO NAME" with no entry (fsck.fat reports a label that is only in the boot sector)
  if (label === "NO NAME" ? rootLabel !== undefined : rootLabel !== label) throw new Error(`the boot sector's label is "${label}" but the root directory's label entry is ${JSON.stringify(rootLabel)}`);
  // every cluster marked used in the FAT belongs to a chain we followed, and the other way round
  let marked = 0;
  for (let c = 2; c < clusters + 2; c++) if (fat(c) !== 0) marked++;
  if (marked !== used.size) throw new Error(`${marked} clusters are marked in the FAT but ${used.size} are in chains`);
  return { type, spc, clusters, volumeId, label, hidden, files, dirs, freeClusters: clusters - used.size };
}

// ---------------------------------------------------------------- cpio

export interface CpioMember { name: string; ino: number; mode: number; uid: number; gid: number; nlink: number; mtime: number; size: number; rmajor: number; rminor: number; data: Uint8Array }

/** Read a newc archive from the first byte to the trailer, checking the magic, the alignment, the name termination and that nothing but zero padding follows. */
export function readCpioRef(a: Uint8Array): CpioMember[] {
  const out: CpioMember[] = [];
  let at = 0;
  const h8 = (o: number): number => {
    const s = ascii(a, o, 8);
    if (!/^[0-9a-f]{8}$/.test(s)) throw new Error(`header field ${JSON.stringify(s)} at ${o} is not 8 lower case hex digits`);
    return parseInt(s, 16);
  };
  for (;;) {
    if (at % 4 !== 0) throw new Error(`member starts at ${at}, not a multiple of 4`);
    if (ascii(a, at, 6) !== "070701") throw new Error(`magic at ${at}`);
    const f = Array.from({ length: 13 }, (_, i) => h8(at + 6 + i * 8));
    const [ino, mode, uid, gid, nlink, mtime, size, , , rmajor, rminor, namesize, check] = f as [number, number, number, number, number, number, number, number, number, number, number, number, number];
    if (check !== 0) throw new Error("c_check must be 0 for 070701");
    if (f[7] !== 0 || f[8] !== 0) throw new Error("device numbers are 0");
    const nameAt = at + 110;
    if (a[nameAt + namesize - 1] !== 0) throw new Error("name is not NUL terminated");
    const name = new TextDecoder().decode(a.subarray(nameAt, nameAt + namesize - 1));
    let dataAt = nameAt + namesize;
    while (dataAt % 4) {
      if (a[dataAt] !== 0) throw new Error("name padding is not zero");
      dataAt++;
    }
    const data = a.slice(dataAt, dataAt + size);
    let next = dataAt + size;
    while (next % 4) {
      if (a[next] !== 0) throw new Error("data padding is not zero");
      next++;
    }
    if (name === "TRAILER!!!") {
      if (next !== a.length) throw new Error(`${a.length - next} bytes after the trailer`);
      return out;
    }
    out.push({ name, ino, mode, uid, gid, nlink, mtime, size, rmajor, rminor, data });
    at = next;
    if (at >= a.length) throw new Error("no trailer");
  }
}
