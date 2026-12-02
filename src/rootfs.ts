// An image's root file system as the entries of a cpio archive.
//
// The input is a walk: an ordered sequence of file entries (path, type, mode, owner, time, link target, device numbers and a way to read the bytes). Where the walk comes from is not
// this module's business: `src/node/` has a reader that flattens the layers of an OCI image into one, and any other source (a directory, a tar, a test) can supply its own.
// The walk must already be flat: one entry per path, later layers already applied. Entries may come in any order; a directory that a path implies but the walk does not list is made.
//
// Order and links: entries are sorted by path (a directory is always before what is in it). A hard link is an entry of kind "hardlink" whose `target` is the path of another file entry
// of the walk; the names of one file are regrouped here so that the first of them in sorted order holds the data and the others link to it, whatever order the walk gave them in.
// Directory times and everything else the walk says are kept; the root directory's own attributes are not (the kernel makes the root itself).
import { BootfileError } from "./errors.ts";
import type { CpioEntry } from "./cpio.ts";

/** One file of an image's root file system, as the walk gives it. Same shape as a cpio entry. */
export type FileEntry = CpioEntry;
/** An ordered walk of files. */
export type FileWalk = Iterable<FileEntry> | AsyncIterable<FileEntry>;

export interface CollectOptions {
  /** Refuse an image with more entries than this (the entry list is kept in memory). */
  maxEntries?: number;
}

export const DEFAULT_MAX_ENTRIES = 2_000_000;
const U32 = 0xffffffff;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The image's files as a tree of entries that can be looked into (symbolic links followed) and turned into the sorted entry list of an archive. */
export interface RootfsTree {
  /** Entries by path (no leading slash). */
  readonly entries: Map<string, CpioEntry>;
  /** The entry a path names, following symbolic links (to a limit of 40), or undefined. `path` may start with a slash. */
  lookup(path: string): CpioEntry | undefined;
  /** Add `entry` if its path is free and its parent directories exist or can be made (they are made, 0755 root). Returns false when it did not go in (a path component is not a directory, or the path is taken). */
  addIfAbsent(entry: CpioEntry, dirMtime: number): boolean;
  /** The text of a regular file (symbolic links followed), or undefined when there is none; at most `max` bytes are read. */
  readText(path: string, max?: number): Promise<string | undefined>;
  /** The sorted entries of the archive, hard links assigned. */
  sorted(): CpioEntry[];
}

function normalize(e: CpioEntry): CpioEntry {
  return { ...e, mode: e.mode & 0o7777, mtime: Math.max(0, Math.min(U32, Math.floor(e.mtime))) };
}

export async function collectRootfs(walk: FileWalk, opts: CollectOptions = {}): Promise<RootfsTree> {
  const max = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const entries = new Map<string, CpioEntry>();
  for await (const raw of walk) {
    if (entries.size >= max) throw new BootfileError("rootfs_too_many", `the image has more than ${max} files and directories; the list of them is kept in memory while the disk is written, so the image is refused.`);
    const e = normalize(raw);
    if (entries.has(e.path)) throw new BootfileError("rootfs_duplicate", `the walk lists the path "${e.path}" twice; it must be flat (one entry per path).`);
    entries.set(e.path, e);
  }
  // directories that paths imply but the walk did not list
  for (const p of [...entries.keys()]) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dp = parts.slice(0, i).join("/");
      if (!entries.has(dp)) entries.set(dp, { path: dp, kind: "dir", mode: 0o755, uid: 0, gid: 0, mtime: 0 });
    }
  }

  const lookup = (p: string): CpioEntry | undefined => {
    let parts = p.split("/").filter((x) => x !== "" && x !== ".");
    let cur: string[] = [];
    for (let hops = 0; parts.length > 0; ) {
      const part = parts[0]!;
      parts = parts.slice(1);
      if (part === "..") { cur.pop(); continue; }
      const here = [...cur, part];
      let e = entries.get(here.join("/"));
      if (!e) return undefined;
      if (e.kind === "hardlink") e = entries.get(e.target!) ?? e;
      if (e.kind === "symlink") {
        if (++hops > 40) return undefined;
        const t = e.target!;
        if (t.startsWith("/")) cur = [];
        parts = [...t.split("/").filter((x) => x !== "" && x !== "."), ...parts];
        continue;
      }
      if (parts.length === 0) return e;
      if (e.kind !== "dir") return undefined;
      cur = here;
    }
    return undefined;
  };

  return {
    entries,
    lookup,
    addIfAbsent(entry, dirMtime) {
      if (entries.has(entry.path)) return false;
      const parts = entry.path.split("/");
      for (let i = 1; i < parts.length; i++) {
        const dp = parts.slice(0, i).join("/");
        const e = entries.get(dp);
        if (e && e.kind !== "dir") return false;
      }
      for (let i = 1; i < parts.length; i++) {
        const dp = parts.slice(0, i).join("/");
        if (!entries.has(dp)) entries.set(dp, { path: dp, kind: "dir", mode: 0o755, uid: 0, gid: 0, mtime: dirMtime });
      }
      entries.set(entry.path, entry);
      return true;
    },
    async readText(path, maxBytes = 1024 * 1024) {
      const e = lookup(path);
      if (!e || e.kind !== "file" || e.data === undefined) return undefined;
      const d = e.data;
      if (d instanceof Uint8Array) return new TextDecoder().decode(d.subarray(0, maxBytes));
      let got = 0;
      const parts: Uint8Array[] = [];
      for await (const c of d.chunks()) {
        parts.push(c);
        got += c.length;
        if (got >= maxBytes) break;
      }
      const all = new Uint8Array(got);
      let o = 0;
      for (const p of parts) { all.set(p, o); o += p.length; }
      return new TextDecoder().decode(all.subarray(0, maxBytes));
    },
    sorted() {
      // every name of one file: the first in sorted order keeps the data, the others link to it
      const rootOf = (e: CpioEntry): CpioEntry => {
        let cur = e;
        for (let hops = 0; cur.kind === "hardlink"; hops++) {
          const t = entries.get(cur.target!);
          if (!t || hops > 40) throw new BootfileError("rootfs_bad_link", `the hard link "${e.path}" points to "${cur.target}", which is not a file of the image.`);
          cur = t;
        }
        if (cur.kind !== "file") throw new BootfileError("rootfs_bad_link", `the hard link "${e.path}" points to "${cur.path}", which is not a regular file.`);
        return cur;
      };
      const names = new Map<string, Set<string>>(); // root path -> every name of the file
      for (const e of entries.values()) {
        if (e.kind !== "hardlink") continue;
        const r = rootOf(e).path;
        const s = names.get(r) ?? new Set([r]);
        s.add(e.path);
        names.set(r, s);
      }
      const head = new Map<string, string>(); // a name -> the name that holds the data of its file
      for (const set of names.values()) {
        const h = [...set].sort(cmp)[0]!;
        for (const n of set) head.set(n, h);
      }
      return [...entries.values()].sort((a, b) => cmp(a.path, b.path)).map((e) => {
        const h = head.get(e.path);
        if (h === undefined) return e;
        const root = rootOf(e);
        if (h === e.path) return { ...root, path: e.path };
        const { data: _data, major: _major, minor: _minor, ...rest } = root;
        void _data; void _major; void _minor;
        return { ...rest, path: e.path, kind: "hardlink" as const, target: h };
      });
    },
  };
}
