// A tar writer for tests: ustar headers, with a pax record for a path or link target that does not fit, written from the format description. Not used by the library.
export interface BuildEntry {
  /** A trailing slash makes a directory when `type` is not given. */
  path: string;
  type?: "file" | "dir" | "symlink" | "hardlink" | "char" | "block" | "fifo";
  data?: string | Uint8Array;
  mode?: number;
  uid?: number;
  gid?: number;
  mtime?: number;
  linkpath?: string;
  devmajor?: number;
  devminor?: number;
}

const enc = new TextEncoder();
const octal = (n: number, width: number): string => n.toString(8).padStart(width - 1, "0") + "\0";

export function header(name: string, o: { mode: number; uid: number; gid: number; size: number; mtime: number; flag: string; link: string; major: number; minor: number }): Uint8Array {
  const h = new Uint8Array(512);
  const put = (s: string, at: number): void => { h.set(enc.encode(s), at); };
  put(name, 0);
  put(octal(o.mode, 8), 100);
  put(octal(o.uid, 8), 108);
  put(octal(o.gid, 8), 116);
  put(octal(o.size, 12), 124);
  put(octal(o.mtime, 12), 136);
  put("        ", 148);
  put(o.flag, 156);
  put(o.link, 157);
  put("ustar\0" + "00", 257);
  put(octal(o.major, 8), 329);
  put(octal(o.minor, 8), 337);
  let sum = 0;
  for (const b of h) sum += b;
  put(octal(sum, 7).slice(0, 6) + "\0 ", 148);
  return h;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = enc.encode(body).length + 1;
  while (String(len).length + enc.encode(body).length !== len) len = String(len).length + enc.encode(body).length;
  return `${len}${body}`;
}

const pad = (n: number): number => (512 - (n % 512)) % 512;

export function buildTar(entries: BuildEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const add = (b: Uint8Array): void => { parts.push(b, new Uint8Array(pad(b.length))); };
  for (const e of entries) {
    const type = e.type ?? (e.path.endsWith("/") ? "dir" : "file");
    const data = typeof e.data === "string" ? enc.encode(e.data) : e.data ?? new Uint8Array(0);
    const flag = { file: "0", dir: "5", symlink: "2", hardlink: "1", char: "3", block: "4", fifo: "6" }[type];
    const path = type === "dir" && !e.path.endsWith("/") ? e.path + "/" : e.path;
    const link = e.linkpath ?? "";
    const mode = e.mode ?? (type === "dir" ? 0o755 : type === "symlink" ? 0o777 : 0o644);
    const size = type === "file" ? data.length : 0;
    const recs = (enc.encode(path).length > 100 ? paxRecord("path", path) : "") + (enc.encode(link).length > 100 ? paxRecord("linkpath", link) : "");
    if (recs !== "") {
      const rb = enc.encode(recs);
      parts.push(header("PaxHeader", { mode: 0o644, uid: 0, gid: 0, size: rb.length, mtime: 0, flag: "x", link: "", major: 0, minor: 0 }));
      add(rb);
    }
    parts.push(header(enc.encode(path).length > 100 ? "long" : path, { mode, uid: e.uid ?? 0, gid: e.gid ?? 0, size, mtime: e.mtime ?? 0, flag, link: enc.encode(link).length > 100 ? "long" : link, major: e.devmajor ?? 0, minor: e.devminor ?? 0 }));
    if (size > 0) add(data);
  }
  parts.push(new Uint8Array(1024));
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
