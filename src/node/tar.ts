// A reader for tar archives, written from the POSIX ustar format with the pax and GNU long-name extensions, over a file (or a byte range of one) and without reading the data
// of members: it reports where each member's data is, and the caller reads that range when it needs it. Node only (it reads files); the layer reader in `layers.ts` is built on it.
import type { FileHandle } from "node:fs/promises";
import { BootfileError } from "../errors.ts";

export type TarKind = "file" | "dir" | "symlink" | "hardlink" | "char" | "block" | "fifo";

export interface TarEntry {
  /** The member's path as the archive gives it (not yet normalized). */
  path: string;
  kind: TarKind;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  /** Seconds since 1970 (whole). */
  mtime: number;
  /** symlink and hardlink: the target as written. */
  linkname: string;
  major: number;
  minor: number;
  /** Where the data starts, from the start of the file (not of the range). */
  dataOffset: number;
}

const BLOCK = 512;
const dec = new TextDecoder();
const cstr = (b: Uint8Array, at: number, len: number): string => {
  let end = at;
  while (end < at + len && b[end] !== 0) end++;
  return dec.decode(b.subarray(at, end));
};

/** A number field: ASCII octal, or (when the top bit of the first byte is set) big-endian binary as GNU tar and pax write numbers that do not fit. */
function num(b: Uint8Array, at: number, len: number): number {
  if ((b[at]! & 0x80) !== 0) {
    let v = b[at]! & 0x7f;
    for (let i = 1; i < len; i++) v = v * 256 + b[at + i]!;
    return v;
  }
  const s = cstr(b, at, len).trim();
  if (s === "") return 0;
  if (!/^[0-7]+$/.test(s)) throw new BootfileError("tar_bad_header", `a tar header has the number field ${JSON.stringify(s)}, which is not octal.`);
  return parseInt(s, 8);
}

function pax(data: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const sp = data.indexOf(0x20, at);
    if (sp < 0) break;
    const len = parseInt(dec.decode(data.subarray(at, sp)), 10);
    if (!Number.isInteger(len) || len < sp - at + 2 || at + len > data.length) throw new BootfileError("tar_bad_header", "a pax extended header record has a bad length.");
    const rec = dec.decode(data.subarray(sp + 1, at + len - 1)); // without the final newline
    const eq = rec.indexOf("=");
    if (eq > 0) out.set(rec.slice(0, eq), rec.slice(eq + 1));
    at += len;
  }
  return out;
}

async function readAt(fh: FileHandle, at: number, len: number): Promise<Uint8Array> {
  const buf = new Uint8Array(len);
  let got = 0;
  while (got < len) {
    const r = await fh.read(buf, got, len - got, at + got);
    if (r.bytesRead === 0) throw new BootfileError("tar_truncated", `the tar archive ends at byte ${at + got} in the middle of a member.`);
    got += r.bytesRead;
  }
  return buf;
}

/**
 * The members of the tar archive that occupies `length` bytes of `fh` from `start` (`length` omitted: to the end of the file). Reports data offsets; reads nothing but headers
 * and the small extension records. A damaged header (checksum), a truncated archive and member types this reader does not handle (sparse files, multi-volume) are errors in words.
 */
export async function* readTar(fh: FileHandle, start = 0, length?: number): AsyncGenerator<TarEntry> {
  const end = start + (length ?? (await fh.stat()).size - start);
  let at = start;
  const globalPax = new Map<string, string>();
  let nextPax = new Map<string, string>();
  let longName: string | undefined;
  let longLink: string | undefined;
  for (;;) {
    if (at + BLOCK > end) {
      if (at < end) throw new BootfileError("tar_truncated", `the tar archive has ${end - at} stray bytes at its end (byte ${at}).`);
      return;
    }
    const h = await readAt(fh, at, BLOCK);
    if (h.every((x) => x === 0)) return; // the end-of-archive block
    // checksum: the sum of all header bytes with the checksum field read as spaces
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
    const want = num(h, 148, 8);
    if (sum !== want) throw new BootfileError("tar_bad_header", `the tar header at byte ${at} fails its checksum (${sum}, the header says ${want}): the archive is damaged or is not a tar file.`);
    const flag = h[156]!;
    const size = num(h, 124, 12);
    const dataOffset = at + BLOCK;
    const next = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
    const type = String.fromCharCode(flag);
    if (type === "x" || type === "g") {
      const rec = pax(await readAt(fh, dataOffset, size));
      if (type === "g") for (const [k, v] of rec) globalPax.set(k, v);
      else nextPax = new Map([...nextPax, ...rec]);
      at = next;
      continue;
    }
    if (type === "L" || type === "K") {
      const text = cstr(await readAt(fh, dataOffset, size), 0, size);
      if (type === "L") longName = text;
      else longLink = text;
      at = next;
      continue;
    }
    let path = cstr(h, 0, 100);
    if (cstr(h, 257, 5) === "ustar") {
      const prefix = cstr(h, 345, 155);
      if (prefix !== "") path = `${prefix}/${path}`;
    }
    let linkname = cstr(h, 157, 100);
    const get = (k: string): string | undefined => nextPax.get(k) ?? globalPax.get(k);
    path = get("path") ?? longName ?? path;
    linkname = get("linkpath") ?? longLink ?? linkname;
    const numeric = (k: string, fallback: number): number => {
      const v = get(k);
      if (v === undefined) return fallback;
      const n = Number(v);
      if (!Number.isFinite(n)) throw new BootfileError("tar_bad_header", `the pax record ${k}=${v} is not a number.`);
      return n;
    };
    let kind: TarKind;
    switch (type) {
      case "0": case "\0": case "7": kind = "file"; break;
      case "1": kind = "hardlink"; break;
      case "2": kind = "symlink"; break;
      case "3": kind = "char"; break;
      case "4": kind = "block"; break;
      case "5": kind = "dir"; break;
      case "6": kind = "fifo"; break;
      default:
        throw new BootfileError("tar_unsupported", `the tar member "${path}" has the type "${type}", which this reader does not handle (sparse files and multi-volume archives are not supported).`);
    }
    const entry: TarEntry = {
      path,
      kind,
      size: kind === "file" ? numeric("size", size) : 0,
      mode: num(h, 100, 8),
      uid: Math.trunc(numeric("uid", num(h, 108, 8))),
      gid: Math.trunc(numeric("gid", num(h, 116, 8))),
      mtime: Math.floor(numeric("mtime", num(h, 136, 12))),
      linkname,
      major: kind === "char" || kind === "block" ? num(h, 329, 8) : 0,
      minor: kind === "char" || kind === "block" ? num(h, 337, 8) : 0,
      dataOffset,
    };
    nextPax = new Map();
    longName = undefined;
    longLink = undefined;
    // pax may replace the size of a member (a file over 8 GiB): the data then spans that many bytes
    const span = kind === "file" ? entry.size : size;
    at = dataOffset + Math.ceil(span / BLOCK) * BLOCK;
    if (kind === "file" && dataOffset + entry.size > end) throw new BootfileError("tar_truncated", `the tar member "${path}" claims ${entry.size} bytes but the archive ends first.`);
    yield entry;
  }
}
