// A `newc` (SVR4, magic "070701") cpio archive writer, the format the Linux kernel unpacks as an initramfs (Documentation/driver-api/early-userspace/buffer-format.rst).
//
// Layout of one member: a 110-byte ASCII header (the magic and thirteen 8-digit hexadecimal fields), the name and its terminating NUL, padding to a multiple of 4 counted from the start
// of the header, the data, padding to a multiple of 4. The archive ends with a member named `TRAILER!!!`. No checksums are stored (`c_check` is 0, as the kernel expects for 070701).
//
// What this writer decides: members are written in the order given; the caller puts every directory before what is in it (checked: the kernel does not make missing parents); inode
// numbers are 1, 2, 3 ... in that order, and the names of one hard-linked file share one (the kernel links entries with equal inode numbers); as GNU cpio does, the file's data is
// stored with the LAST name of a link group and the earlier names have size 0 (the kernel opens a later name without truncating, so either order works there; this one is what
// other readers expect). The device number fields are 0.
//
// What newc cannot carry, refused in words: a file or symbolic link target that is 4 GiB or more (the size field has 8 hex digits), a name over 4095 bytes (the kernel's PATH_MAX counting
// the NUL), user or group ids or times outside 0..2^32-1, device numbers over 2^32-1. Pure: no DOM, no Node.
import { BootfileError, sizeWords } from "./errors.ts";

export type CpioKind = "file" | "dir" | "symlink" | "hardlink" | "char" | "block" | "fifo";

/** The data of a file: bytes, or a size and a function that reads them again each time the archive is written. */
export type CpioData = Uint8Array | { size: number; chunks: () => AsyncIterable<Uint8Array> | Iterable<Uint8Array> };

export interface CpioEntry {
  /** Path from the root, no leading slash, no `.` or `..`, no empty part: "etc/passwd". */
  path: string;
  kind: CpioKind;
  /** Permission bits and setuid/setgid/sticky (0..0o7777). The type bits are added from `kind`. */
  mode: number;
  uid: number;
  gid: number;
  /** Seconds since 1970. */
  mtime: number;
  /** file: its data (absent: an empty file). */
  data?: CpioData;
  /** symlink: where it points. hardlink: the path of an EARLIER file entry it is another name of. */
  target?: string;
  /** char and block: the device numbers. */
  major?: number;
  minor?: number;
}

const U32 = 0xffffffff;
const MAX_NAME = 4095;
const S_IFMT: Record<Exclude<CpioKind, "hardlink">, number> = { file: 0o100000, dir: 0o040000, symlink: 0o120000, char: 0o020000, block: 0o060000, fifo: 0o010000 };
const enc = new TextEncoder();

export interface CpioPlan {
  readonly entries: readonly CpioEntry[];
  /** Exact size of the archive in bytes (the trailer included). */
  readonly size: number;
  /** Number of members written before the trailer. */
  readonly members: number;
  readonly files: number;
  readonly dataBytes: number;
}

const dataSize = (d: CpioData | undefined): number => (d === undefined ? 0 : d instanceof Uint8Array ? d.length : d.size);
const pad4 = (n: number): number => (4 - (n & 3)) & 3;
const memberHeaderSize = (nameBytes: number): number => 110 + nameBytes + 1 + pad4(110 + nameBytes + 1);

function checkU32(what: string, path: string, v: number | undefined): number {
  if (v === undefined || !Number.isInteger(v) || v < 0 || v > U32) {
    throw new BootfileError("cpio_field_range", `${what} of "${path}" is ${String(v)}; the newc format stores it in 8 hexadecimal digits, so it must be a whole number from 0 to ${U32}.`);
  }
  return v;
}

/** Validate the entries and compute the archive's exact size. Throws BootfileError for anything newc cannot carry or the kernel would not unpack. */
export function planCpio(entries: readonly CpioEntry[]): CpioPlan {
  const kinds = new Map<string, CpioKind>();
  let size = 0;
  let files = 0;
  let dataBytes = 0;
  for (const e of entries) {
    const p = e.path;
    if (p === "" || p.startsWith("/") || p.endsWith("/") || p.split("/").some((c) => c === "" || c === "." || c === "..")) {
      throw new BootfileError("cpio_bad_path", `"${p}" is not a path the archive can hold: it must be relative to the root, with no empty, "." or ".." part.`);
    }
    if (p.includes("\0")) throw new BootfileError("cpio_bad_path", `a path contains a NUL byte (${JSON.stringify(p)}); an archive name ends at the first one.`);
    const nameBytes = enc.encode(p).length;
    if (nameBytes > MAX_NAME) throw new BootfileError("cpio_name_too_long", `the path "${p.slice(0, 60)}..." is ${nameBytes} bytes; the kernel's initramfs unpacker takes names up to ${MAX_NAME} bytes, so the image cannot be carried.`);
    if (kinds.has(p)) throw new BootfileError("cpio_duplicate", `the path "${p}" is listed twice; the later member would silently replace the earlier one, so the archive is not written.`);
    const slash = p.lastIndexOf("/");
    if (slash >= 0 && kinds.get(p.slice(0, slash)) !== "dir") {
      throw new BootfileError("cpio_parent_missing", `"${p}" comes before its directory "${p.slice(0, slash)}" (or the directory is missing); the kernel does not create parents, so the directory must be listed first.`);
    }
    checkU32("the owner", p, e.uid);
    checkU32("the group", p, e.gid);
    checkU32("the modification time", p, e.mtime);
    if (!Number.isInteger(e.mode) || e.mode < 0 || e.mode > 0o7777) throw new BootfileError("cpio_field_range", `the mode of "${p}" is ${e.mode}; it must be the permission bits only (0 to 0o7777).`);
    let body = 0;
    if (e.kind === "file") {
      body = dataSize(e.data);
      files++;
      if (body > U32) {
        throw new BootfileError("cpio_file_too_big", `"${p}" is ${sizeWords(body)}; the newc format stores a file's size in 8 hexadecimal digits, so a file of 4 GiB or more cannot go into the initramfs. Remove it from the image or use a smaller image.`);
      }
    } else if (e.kind === "symlink") {
      if (e.target === undefined || e.target === "") throw new BootfileError("cpio_bad_link", `the symbolic link "${p}" has no target.`);
      body = enc.encode(e.target).length;
      if (body > MAX_NAME) throw new BootfileError("cpio_bad_link", `the symbolic link "${p}" points to a target of ${body} bytes, more than the ${MAX_NAME} the kernel unpacks.`);
    } else if (e.kind === "hardlink") {
      const t = e.target !== undefined ? kinds.get(e.target) : undefined;
      if (t !== "file") throw new BootfileError("cpio_bad_link", `the hard link "${p}" names "${String(e.target)}", which is not an earlier regular file of the archive.`);
    } else if (e.kind === "char" || e.kind === "block") {
      checkU32("the major device number", p, e.major);
      checkU32("the minor device number", p, e.minor);
    }
    kinds.set(p, e.kind);
    // a hard link's data is stored with the last name of its group; the total is the same wherever it goes, so it is counted once, with the file
    dataBytes += body;
    size += memberHeaderSize(nameBytes) + body + pad4(body);
  }
  size += memberHeaderSize(10); // TRAILER!!!
  return { entries, size, members: entries.length, files, dataBytes };
}

const HEX = "0123456789abcdef";
function hex8(out: Uint8Array, at: number, v: number): void {
  for (let i = 7; i >= 0; i--) {
    out[at + i] = HEX.charCodeAt(v & 15);
    v >>>= 4;
  }
}

function header(ino: number, mode: number, uid: number, gid: number, nlink: number, mtime: number, size: number, rmaj: number, rmin: number, name: Uint8Array): Uint8Array {
  const out = new Uint8Array(memberHeaderSize(name.length)); // zero filled: the NUL and the padding
  out.set([0x30, 0x37, 0x30, 0x37, 0x30, 0x31], 0); // "070701"
  const f = [ino, mode, uid, gid, nlink, mtime, size, 0, 0, rmaj, rmin, name.length + 1, 0];
  for (let i = 0; i < 13; i++) hex8(out, 6 + i * 8, f[i]! >>> 0);
  out.set(name, 110);
  return out;
}

/** Small members are gathered into pieces of about this size before they are handed on. */
const GATHER = 256 * 1024;

/** The archive as chunks. Each call writes the archive again from the entries. A data source that gives a different number of bytes than its declared size fails the call in words. */
export async function* cpioChunks(plan: CpioPlan): AsyncGenerator<Uint8Array> {
  const entries = plan.entries;
  // hard link groups: the file entry that starts a group, and every name of the group in archive order (the last one carries the data)
  const groupOf = new Map<string, string>();
  const names = new Map<string, string[]>();
  const fileEntry = new Map<string, CpioEntry>();
  for (const e of entries) {
    if (e.kind === "file") {
      groupOf.set(e.path, e.path);
      names.set(e.path, [e.path]);
      fileEntry.set(e.path, e);
    } else if (e.kind === "hardlink") {
      const g = groupOf.get(e.target!)!;
      groupOf.set(e.path, g);
      names.get(g)!.push(e.path);
    }
  }
  const groupIno = new Map<string, number>();

  let pending: Uint8Array[] = [];
  let pendingLen = 0;
  const flush = (): Uint8Array => {
    const out = new Uint8Array(pendingLen);
    let o = 0;
    for (const p of pending) {
      out.set(p, o);
      o += p.length;
    }
    pending = [];
    pendingLen = 0;
    return out;
  };
  const add = (b: Uint8Array): void => {
    pending.push(b);
    pendingLen += b.length;
  };

  let ino = 0;
  for (const e of entries) {
    const name = enc.encode(e.path);
    let thisIno: number;
    let nlink = 1;
    let mode: number;
    let size = 0;
    let rmaj = 0;
    let rmin = 0;
    let body: CpioData | undefined;
    let owner: CpioEntry = e;
    if (e.kind === "file" || e.kind === "hardlink") {
      const g = groupOf.get(e.path)!;
      const ms = names.get(g)!;
      let gi = groupIno.get(g);
      if (gi === undefined) {
        gi = ++ino;
        groupIno.set(g, gi);
      }
      thisIno = gi;
      nlink = ms.length;
      owner = fileEntry.get(g)!; // every name of one file has the mode, owner and time of its first name
      mode = S_IFMT.file | owner.mode;
      if (ms[ms.length - 1] === e.path) {
        body = owner.data;
        size = dataSize(body);
      }
    } else {
      thisIno = ++ino;
      mode = S_IFMT[e.kind] | e.mode;
      nlink = e.kind === "dir" ? 2 : 1;
      if (e.kind === "symlink") {
        body = enc.encode(e.target!);
        size = body.length;
      }
      if (e.kind === "char" || e.kind === "block") {
        rmaj = e.major!;
        rmin = e.minor!;
      }
    }
    add(header(thisIno, mode, owner.uid, owner.gid, nlink, owner.mtime, size, rmaj, rmin, name));
    if (size > 0 && body !== undefined) {
      if (body instanceof Uint8Array) {
        add(body);
      } else {
        if (pendingLen > 0) yield flush();
        let written = 0;
        for await (const c of body.chunks()) {
          written += c.length;
          if (written > size) break;
          yield c;
        }
        if (written !== size) {
          throw new BootfileError("source_changed", `"${e.path}" gave ${written >= size ? "more" : String(written)} bytes but its size was ${size} when the archive was measured: the image changed while it was read, so the archive is not written.`);
        }
      }
      const pd = pad4(size);
      if (pd) add(new Uint8Array(pd));
    }
    if (pendingLen >= GATHER) yield flush();
  }
  add(header(0, 0, 0, 0, 1, 0, 0, 0, 0, enc.encode("TRAILER!!!")));
  yield flush();
}

/** Convenience: plan and return the archive as a stream. */
export function cpioStream(entries: readonly CpioEntry[]): ReadableStream<Uint8Array> {
  const plan = planCpio(entries);
  let it: AsyncGenerator<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      it ??= cpioChunks(plan);
      const r = await it.next();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    async cancel() {
      await it?.return(undefined);
    },
  });
}
