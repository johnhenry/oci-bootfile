// A FAT16 / FAT32 volume writer for an EFI System Partition: what the firmware needs to find and read files, nothing else. (Microsoft's "FAT: General Overview of On-Disk Format",
// the one the UEFI specification points to; section numbers below are not quoted, the field names are.)
//
// WHICH FAT IT IS is decided by the number of clusters, and only by that (the specification says so, and a driver does exactly that; the label in the boot sector is informational):
// fewer than 4085 clusters is FAT12 (not written here: refused), 4085 to 65524 is FAT16, 65525 or more is FAT32. FAT32 is preferred (the UEFI specification asks for it on a system
// partition): the volume is FAT32 with the largest cluster size of 1, 2, 4 or 8 sectors that still gives 65525 clusters, which is every volume from about 33 MiB up (4 KiB clusters from
// 256 MiB). A smaller volume is FAT16 with the smallest cluster size that keeps it under 65525 clusters (a 1 sector cluster up to about 32 MiB). The volume must hold at least 4085 clusters.
//
// What is written: the boot sector (BIOS parameter block), for FAT32 the FSInfo sector and the backup boot sector (sector 6), two identical FATs, the root directory (a fixed area on FAT16,
// a cluster chain on FAT32), subdirectories with `.` and `..`, and files. Every file and directory is ONE contiguous run of clusters, so a chain is just "next cluster" ending in
// end-of-chain, and there is no deletion and no fragmentation. Names: a name that is exactly an upper case 8.3 name is stored as that; any other is stored as VFAT long-name entries
// (UCS-2, 13 characters per entry, last piece first, each carrying the checksum of the short alias) followed by a generated short alias (`LOADER~1.CON`), unique in its directory.
// Times are fixed (the `timestamp` option, written as the fields of that UTC time), so the same input gives the same bytes.
import { BootfileError } from "./errors.ts";
import { SECTOR, MIB } from "./gpt.ts";
import type { ByteSource, Segment } from "./segments.ts";

export type FatData = Uint8Array | { size: number; open: ByteSource; label: string };
export interface FatFileNode { kind: "file"; data: FatData }
export interface FatDirNode { kind: "dir"; children: Map<string, FatNode> }
export type FatNode = FatFileNode | FatDirNode;

export const fatDir = (children: Iterable<[string, FatNode]> = []): FatDirNode => ({ kind: "dir", children: new Map(children) });
export const fatFile = (data: FatData): FatFileNode => ({ kind: "file", data });

export interface FatOptions {
  /** Size of the volume in 512-byte sectors. */
  totalSectors: number;
  /** Sectors before the volume on the disk (the partition's first LBA): the BPB's hidden sectors. */
  hiddenSectors: number;
  /** The volume serial number (32 bits). */
  volumeId: number;
  /** Up to 11 characters of the valid short-name set; stored upper case. */
  label: string;
  /** Seconds since 1970; written as the date and time fields of that moment in UTC. Must be in 1980..2107. */
  timestamp: number;
}

export interface FatFileInfo { path: string; firstCluster: number; size: number }

export interface FatLayout {
  type: "FAT16" | "FAT32";
  totalSectors: number;
  sectorsPerCluster: number;
  clusterBytes: number;
  /** Number of data clusters (numbered 2 .. clusters+1). */
  clusters: number;
  usedClusters: number;
  reservedSectors: number;
  fatSectors: number;
  rootDirSectors: number;
  /** First sector of the data region (cluster 2), from the start of the volume. */
  dataStartSector: number;
  files: FatFileInfo[];
  /** The whole volume, start to end, as segments. */
  segments: Segment[];
}

/** The largest and smallest file the volume can hold: FAT stores a size in 32 bits. */
export const FAT_MAX_FILE = 0xffffffff;
const ENTRIES_PER_DIR_MAX = 65536;

interface Geometry { type: "FAT16" | "FAT32"; spc: number; reserved: number; rootSectors: number; fatSectors: number; clusters: number }

function geometry(ts: number, type: "FAT16" | "FAT32", spc: number): Geometry {
  const reserved = type === "FAT32" ? 32 : 1;
  const rootSectors = type === "FAT32" ? 0 : 32; // 512 entries of 32 bytes
  // Microsoft's formula for the size of one FAT (it may come out a sector too large, never too small)
  const t1 = ts - (reserved + rootSectors);
  let t2 = 256 * spc + 2;
  if (type === "FAT32") t2 = Math.floor(t2 / 2);
  const fatSectors = Math.ceil(t1 / t2);
  const clusters = Math.floor((ts - (reserved + 2 * fatSectors + rootSectors)) / spc);
  return { type, spc, reserved, rootSectors, fatSectors, clusters };
}

/** The type and cluster size of a volume of `ts` sectors by the rules in the header of this file. */
export function chooseGeometry(ts: number): Geometry {
  for (const spc of [8, 4, 2, 1]) {
    const g = geometry(ts, "FAT32", spc);
    if (g.clusters >= 65525 && g.clusters <= 0x0ffffff4) return g;
  }
  for (const spc of [1, 2, 4, 8, 16, 32, 64]) {
    const g = geometry(ts, "FAT16", spc);
    if (g.clusters <= 65524) {
      if (g.clusters < 4085) {
        throw new BootfileError("fat_too_small", `a volume of ${ts} sectors (${(ts * SECTOR / MIB).toFixed(1)} MiB) holds only ${g.clusters} clusters; below 4085 a volume is FAT12, which this writer does not make. Use at least 2 MiB (the partition is always at least 8 MiB).`);
      }
      return g;
    }
  }
  throw new BootfileError("fat_too_big", `a volume of ${ts} sectors is too large for the cluster sizes this writer uses.`);
}

// ---------- names ----------

const SHORT_OK = /^[A-Z0-9!#$%&'()\-@^_`{}~]+$/;
const LFN_BAD = /["*/:<>?\\|\u0000-\u001f\u007f]/;

function checkName(name: string): void {
  if (name.length === 0 || name.length > 255) throw new BootfileError("fat_bad_name", `the file name "${name.slice(0, 40)}" is ${name.length} characters; a FAT name is 1 to 255 UTF-16 characters.`);
  if (name === "." || name === ".." || /[. ]$/.test(name) || LFN_BAD.test(name)) {
    throw new BootfileError("fat_bad_name", `the file name ${JSON.stringify(name)} cannot be stored on a FAT volume: it must not be "." or "..", must not end in a dot or a space, and must not contain control characters or any of " * / : < > ? \\ |.`);
  }
}

/** The exact 8.3 form of `name` when it already is one (upper case, valid characters), else undefined. */
function exact83(name: string): [string, string] | undefined {
  const dot = name.lastIndexOf(".");
  const base = dot < 0 ? name : name.slice(0, dot);
  const ext = dot < 0 ? "" : name.slice(dot + 1);
  if (base.length < 1 || base.length > 8 || ext.length > 3) return undefined;
  if (!SHORT_OK.test(base) || (ext.length > 0 && !SHORT_OK.test(ext))) return undefined;
  return [base, ext];
}

function pack83(base: string, ext: string): Uint8Array {
  const b = new Uint8Array(11).fill(0x20);
  for (let i = 0; i < base.length; i++) b[i] = base.charCodeAt(i);
  for (let i = 0; i < ext.length; i++) b[8 + i] = ext.charCodeAt(i);
  return b;
}

const text83 = (b: Uint8Array): string => String.fromCharCode(...b.subarray(0, 8)).trimEnd() + (b[8] !== 0x20 ? "." + String.fromCharCode(...b.subarray(8, 11)).trimEnd() : "");

/** The short alias of `name` and whether a long-name entry set is needed to keep the name as written. `taken` holds the aliases already used in the directory (as text). */
export function shortAlias(name: string, taken: Set<string>): { short: Uint8Array; lfn: boolean } {
  checkName(name);
  const ex = exact83(name);
  if (ex) {
    const s = pack83(ex[0], ex[1]);
    if (!taken.has(text83(s))) return { short: s, lfn: false };
  }
  // generated alias: upper case, spaces and dots removed (the last dot starts the extension), other invalid characters become "_"
  const up = name.toUpperCase().replace(/^[. ]+/, "");
  const dot = up.lastIndexOf(".");
  const rawBase = dot < 0 ? up : up.slice(0, dot);
  const rawExt = dot < 0 ? "" : up.slice(dot + 1);
  const clean = (s: string): { s: string; lossy: boolean } => {
    let lossy = false;
    let o = "";
    for (const ch of s.replace(/[ .]/g, () => ((lossy = true), ""))) {
      if (SHORT_OK.test(ch)) o += ch;
      else { o += "_"; lossy = true; }
    }
    return { s: o, lossy };
  };
  const b = clean(rawBase);
  const e = clean(rawExt);
  const ext = e.s.slice(0, 3);
  const lossy = b.lossy || e.lossy || b.s.length > 8 || e.s.length > 3;
  const base = b.s === "" ? "_" : b.s;
  if (!lossy) {
    const s = pack83(base, ext);
    if (!taken.has(text83(s))) return { short: s, lfn: true };
  }
  for (let n = 1; n < 1000000; n++) {
    const tail = "~" + n;
    const s = pack83(base.slice(0, 8 - tail.length) + tail, ext);
    if (!taken.has(text83(s))) return { short: s, lfn: true };
  }
  throw new BootfileError("fat_bad_name", `no free short alias for "${name}" in its directory.`);
}

function lfnChecksum(short: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 11; i++) sum = (((sum & 1) << 7) + (sum >> 1) + short[i]!) & 0xff;
  return sum;
}

function put16(b: Uint8Array, at: number, v: number): void { b[at] = v & 255; b[at + 1] = (v >>> 8) & 255; }
function put32(b: Uint8Array, at: number, v: number): void { b[at] = v & 255; b[at + 1] = (v >>> 8) & 255; b[at + 2] = (v >>> 16) & 255; b[at + 3] = (v >>> 24) & 255; }

/** The long-name entries of `name`, in the order they are stored on disk (the last piece, flagged 0x40, first). */
function lfnEntries(name: string, checksum: number): Uint8Array[] {
  const units: number[] = [];
  for (let i = 0; i < name.length; i++) units.push(name.charCodeAt(i));
  const pieces = Math.ceil(units.length / 13);
  const out: Uint8Array[] = [];
  for (let p = pieces; p >= 1; p--) {
    const e = new Uint8Array(32);
    e[0] = p | (p === pieces ? 0x40 : 0);
    e[11] = 0x0f;
    e[12] = 0;
    e[13] = checksum;
    const slots = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
    for (let k = 0; k < 13; k++) {
      const idx = (p - 1) * 13 + k;
      const v = idx < units.length ? units[idx]! : idx === units.length ? 0x0000 : 0xffff;
      put16(e, slots[k]!, v);
    }
    out.push(e);
  }
  return out;
}

// ---------- time ----------

function dosDateTime(ts: number): { date: number; time: number } {
  const d = new Date(ts * 1000);
  const y = d.getUTCFullYear();
  if (y < 1980 || y > 2107) throw new BootfileError("fat_bad_time", `the timestamp ${ts} is the year ${y}; a FAT volume stores years 1980 to 2107.`);
  return { date: ((y - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(), time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1) };
}

// ---------- planning ----------

interface DirPlan {
  path: string;
  parent: DirPlan | undefined;
  rows: { name: string; node: FatNode; short: Uint8Array; lfn: boolean; path: string }[];
  /** Directory entries needed (long-name pieces, aliases, and `.` / `..` for a subdirectory). */
  entryCount: number;
  clusters: number;
  first: number;
}

const sizeOf = (d: FatData): number => (d instanceof Uint8Array ? d.length : d.size);

/** Lay the tree out in a volume of `o.totalSectors` sectors and produce the volume's segments. Throws `fat_no_room` when the contents do not fit. */
export function planFat(root: FatDirNode, o: FatOptions): FatLayout {
  const g = chooseGeometry(o.totalSectors);
  const clusterBytes = g.spc * SECTOR;
  const label = o.label.toUpperCase();
  if (!/^[A-Z0-9 !#$%&'()\-@^_`{}~]{0,11}$/.test(label)) throw new BootfileError("fat_bad_name", `the volume label ${JSON.stringify(o.label)} must be up to 11 characters of A-Z, 0-9 and ! # $ % & ' ( ) - @ ^ _ \` { } ~.`);
  const { date, time } = dosDateTime(o.timestamp);

  // 1. names and directory sizes
  const dirs: DirPlan[] = [];
  const build = (node: FatDirNode, path: string, parent: DirPlan | undefined): DirPlan => {
    const names = [...node.children.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const seen = new Set<string>();
    const taken = new Set<string>();
    const dp: DirPlan = { path, parent, rows: [], entryCount: parent ? 2 : label !== "" ? 1 : 0, clusters: 0, first: 0 };
    dirs.push(dp);
    for (const name of names) {
      const key = name.toUpperCase();
      if (seen.has(key)) throw new BootfileError("fat_duplicate_name", `two names in "${path || "/"}" differ only in case ("${name}"); FAT treats them as one name.`);
      seen.add(key);
      const a = shortAlias(name, taken);
      taken.add(text83(a.short));
      const lfnCount = a.lfn ? Math.ceil(name.length / 13) : 0;
      dp.rows.push({ name, node: node.children.get(name)!, short: a.short, lfn: a.lfn, path: path ? `${path}/${name}` : name });
      dp.entryCount += lfnCount + 1;
    }
    if (dp.entryCount > ENTRIES_PER_DIR_MAX) throw new BootfileError("fat_dir_full", `the directory "${path || "/"}" would hold ${dp.entryCount} entries; a FAT directory holds at most ${ENTRIES_PER_DIR_MAX}.`);
    if (g.type === "FAT16" && !parent && dp.entryCount > 512) {
      throw new BootfileError("fat_dir_full", `the root directory would hold ${dp.entryCount} entries; a FAT16 root directory has 512.`);
    }
    dp.clusters = g.type === "FAT16" && !parent ? 0 : Math.max(1, Math.ceil((dp.entryCount * 32) / clusterBytes));
    for (const r of dp.rows) if (r.node.kind === "dir") build(r.node, r.path, dp);
    return dp;
  };
  build(root, "", undefined);

  // 2. clusters: directories first, then files, both in the order of the sorted tree
  let next = 2;
  for (const d of dirs) {
    if (d.clusters > 0) { d.first = next; next += d.clusters; }
  }
  const files: { path: string; data: FatData; size: number; first: number; clusters: number }[] = [];
  for (const d of dirs) {
    for (const r of d.rows) {
      if (r.node.kind !== "file") continue;
      const size = sizeOf(r.node.data);
      if (size > FAT_MAX_FILE) throw new BootfileError("fat_file_too_big", `"${r.path}" is ${size} bytes; a FAT volume stores a file's size in 32 bits, so a file of 4 GiB or more cannot be on the partition.`);
      const clusters = Math.ceil(size / clusterBytes);
      files.push({ path: r.path, data: r.node.data, size, first: clusters > 0 ? next : 0, clusters });
      next += clusters;
    }
  }
  const used = next - 2;
  if (used > g.clusters) {
    throw new BootfileError("fat_no_room", `the contents need ${used} clusters of ${clusterBytes} bytes but a volume of ${o.totalSectors} sectors has ${g.clusters}.`);
  }
  const firstOf = new Map<string, number>();
  for (const f of files) firstOf.set(f.path, f.first);
  const dirFirst = new Map<string, number>();
  for (const d of dirs) dirFirst.set(d.path, d.clusters > 0 ? d.first : 0);

  // 3. the FAT: contiguous runs
  const entryBytes = g.type === "FAT32" ? 4 : 2;
  const fat = new Uint8Array(g.fatSectors * SECTOR);
  const setFat = (n: number, v: number): void => {
    if (entryBytes === 4) put32(fat, n * 4, v >>> 0);
    else put16(fat, n * 2, v);
  };
  const EOC = g.type === "FAT32" ? 0x0fffffff : 0xffff;
  setFat(0, g.type === "FAT32" ? 0x0ffffff8 : 0xfff8);
  setFat(1, EOC);
  const run = (first: number, n: number): void => {
    for (let i = 0; i < n; i++) setFat(first + i, i === n - 1 ? EOC : first + i + 1);
  };
  for (const d of dirs) if (d.clusters > 0) run(d.first, d.clusters);
  for (const f of files) if (f.clusters > 0) run(f.first, f.clusters);

  // 4. directory bytes
  const dirBytes = (d: DirPlan): Uint8Array => {
    const size = g.type === "FAT16" && !d.parent ? g.rootSectors * SECTOR : d.clusters * clusterBytes;
    const out = new Uint8Array(size);
    let at = 0;
    const entry = (short: Uint8Array, attr: number, first: number, fsize: number): void => {
      out.set(short, at);
      out[at + 11] = attr;
      put16(out, at + 14, time);
      put16(out, at + 16, date);
      put16(out, at + 18, date);
      put16(out, at + 20, (first >>> 16) & 0xffff);
      put16(out, at + 22, time);
      put16(out, at + 24, date);
      put16(out, at + 26, first & 0xffff);
      put32(out, at + 28, fsize);
      at += 32;
    };
    if (!d.parent && label !== "") {
      // the volume label is also an entry of the root directory (attribute 0x08); a checker such as fsck.fat reports a label that is only in the boot sector
      const l = new Uint8Array(11).fill(0x20);
      l.set(new TextEncoder().encode(label));
      entry(l, 0x08, 0, 0);
    }
    if (d.parent) {
      const dot = new Uint8Array(11).fill(0x20);
      dot[0] = 0x2e;
      entry(dot, 0x10, d.first, 0);
      const dd = new Uint8Array(11).fill(0x20);
      dd[0] = 0x2e; dd[1] = 0x2e;
      entry(dd, 0x10, d.parent.parent ? d.parent.first : 0, 0); // ".." of a first-level directory is 0, not the root's cluster
    }
    for (const r of d.rows) {
      if (r.lfn) for (const e of lfnEntries(r.name, lfnChecksum(r.short))) { out.set(e, at); at += 32; }
      if (r.node.kind === "dir") entry(r.short, 0x10, dirFirst.get(r.path)!, 0);
      else entry(r.short, 0x20, firstOf.get(r.path)!, sizeOf(r.node.data));
    }
    return out;
  };

  // 5. the boot sector and, for FAT32, the FSInfo and the backup
  const rsvd = new Uint8Array(g.reserved * SECTOR);
  const boot = rsvd.subarray(0, SECTOR);
  boot.set([0xeb, g.type === "FAT32" ? 0x58 : 0x3c, 0x90], 0);
  boot.set(new TextEncoder().encode("MSWIN4.1"), 3);
  put16(boot, 11, SECTOR);
  boot[13] = g.spc;
  put16(boot, 14, g.reserved);
  boot[16] = 2;
  put16(boot, 17, g.type === "FAT32" ? 0 : 512);
  put16(boot, 19, g.type === "FAT16" && o.totalSectors < 65536 ? o.totalSectors : 0);
  boot[21] = 0xf8;
  put16(boot, 22, g.type === "FAT16" ? g.fatSectors : 0);
  put16(boot, 24, 32);
  put16(boot, 26, 64);
  put32(boot, 28, o.hiddenSectors);
  put32(boot, 32, g.type === "FAT16" && o.totalSectors < 65536 ? 0 : o.totalSectors);
  const labelBytes = new Uint8Array(11).fill(0x20);
  labelBytes.set(new TextEncoder().encode(label || "NO NAME"));
  const fsType = new TextEncoder().encode(g.type === "FAT32" ? "FAT32   " : "FAT16   ");
  if (g.type === "FAT32") {
    put32(boot, 36, g.fatSectors);
    put16(boot, 40, 0); // both FATs active, mirrored
    put16(boot, 42, 0); // version 0.0
    put32(boot, 44, 2); // root directory's first cluster
    put16(boot, 48, 1); // FSInfo
    put16(boot, 50, 6); // backup boot sector
    boot[64] = 0x80;
    boot[66] = 0x29;
    put32(boot, 67, o.volumeId);
    boot.set(labelBytes, 71);
    boot.set(fsType, 82);
  } else {
    boot[36] = 0x80;
    boot[38] = 0x29;
    put32(boot, 39, o.volumeId);
    boot.set(labelBytes, 43);
    boot.set(fsType, 54);
  }
  boot[510] = 0x55;
  boot[511] = 0xaa;
  if (g.type === "FAT32") {
    const fsi = rsvd.subarray(SECTOR, 2 * SECTOR);
    put32(fsi, 0, 0x41615252);
    put32(fsi, 484, 0x61417272);
    put32(fsi, 488, g.clusters - used); // free clusters
    put32(fsi, 492, used + 2 <= g.clusters + 1 ? used + 2 : 0xffffffff); // the first free cluster
    put32(fsi, 508, 0xaa550000);
    rsvd.subarray(2 * SECTOR, 3 * SECTOR).set([0x55, 0xaa], 510);
    rsvd.set(rsvd.subarray(0, 3 * SECTOR), 6 * SECTOR); // backup of sectors 0 to 2
  }

  // 6. the segments, in disk order
  const segments: Segment[] = [{ kind: "bytes", data: rsvd }, { kind: "bytes", data: fat }, { kind: "bytes", data: fat }];
  if (g.type === "FAT16") segments.push({ kind: "bytes", data: dirBytes(dirs[0]!) });
  let written = 0;
  for (const d of dirs) {
    if (d.clusters === 0) continue;
    const b = dirBytes(d);
    segments.push({ kind: "bytes", data: b });
    written += b.length;
  }
  for (const f of files) {
    if (f.size === 0) continue;
    if (f.data instanceof Uint8Array) segments.push({ kind: "bytes", data: f.data });
    else segments.push({ kind: "source", length: f.size, open: f.data.open, label: f.data.label });
    const pad = f.clusters * clusterBytes - f.size;
    if (pad > 0) segments.push({ kind: "zeros", length: pad });
    written += f.clusters * clusterBytes;
  }
  const front = (g.reserved + 2 * g.fatSectors + g.rootSectors) * SECTOR;
  const rest = o.totalSectors * SECTOR - front - written;
  if (rest > 0) segments.push({ kind: "zeros", length: rest });

  return {
    type: g.type,
    totalSectors: o.totalSectors,
    sectorsPerCluster: g.spc,
    clusterBytes,
    clusters: g.clusters,
    usedClusters: used,
    reservedSectors: g.reserved,
    fatSectors: g.fatSectors,
    rootDirSectors: g.rootSectors,
    dataStartSector: g.reserved + 2 * g.fatSectors + g.rootSectors,
    files: files.map((f) => ({ path: f.path, firstCluster: f.first, size: f.size })),
    segments,
  };
}

/**
 * The smallest volume, a whole number of `alignSectors`, that holds the tree and leaves at least `slackBytes` free after it.
 * The size of the FATs and the cluster size depend on the volume's size, so this plans, checks and grows until the contents fit.
 */
export function chooseVolumeSectors(root: FatDirNode, o: Omit<FatOptions, "totalSectors">, slackBytes: number, alignSectors: number, minSectors: number): number {
  let content = 0;
  const walk = (n: FatNode): void => {
    if (n.kind === "file") content += sizeOf(n.data) + 4096;
    else for (const c of n.children.values()) { content += 1024; walk(c); }
  };
  walk(root);
  const align = (s: number): number => Math.ceil(s / alignSectors) * alignSectors;
  let sectors = align(Math.max(minSectors, Math.ceil((content + slackBytes) / SECTOR)));
  for (let i = 0; i < 200; i++) {
    try {
      const l = planFat(root, { ...o, totalSectors: sectors });
      if ((l.clusters - l.usedClusters) * l.clusterBytes >= slackBytes) return sectors;
    } catch (e) {
      if (!(e instanceof BootfileError) || e.code !== "fat_no_room") throw e;
    }
    sectors += alignSectors;
  }
  throw new BootfileError("fat_no_room", "the contents could not be fitted into any volume size this writer tried.");
}
