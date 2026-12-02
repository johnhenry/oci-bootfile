// Flatten the layers of an image into one walk of files, written from the OCI image specification's "Layer" section (image-spec layer.md): the layers are applied in order, base first;
// an entry replaces what a lower layer has at its path; a whiteout (`.wh.<name>`) removes `<name>` of the lower layers, and an opaque marker (`.wh..wh..opq`) removes everything
// the lower layers have in its directory; neither touches what the SAME layer adds; a hard link is another name of a file already in the layer or below it.
//
// A layer is a tar archive, plain or gzip compressed (found by its first bytes, not its media type). A gzip layer is decompressed once into a temporary file so that the data of its
// files can be read again by offset: the disk writer reads every file twice. Nothing is written but those temporary files, which `close()` removes.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { CpioEntry } from "../cpio.ts";
import { BootfileError } from "../errors.ts";
import { readTar } from "./tar.ts";
import type { TarEntry } from "./tar.ts";

/** Where a layer's bytes are: a byte range of a file. */
export interface LayerSource {
  path: string;
  offset: number;
  length: number;
  /** Where it came from, for messages ("layer 2 (sha256:ab12...)"). */
  label: string;
}

export interface FlatLayers {
  files: CpioEntry[];
  close(): Promise<void>;
}

const READ_CHUNK = 1024 * 1024;

/** Is the byte range of `path` a gzip stream? (Its first two bytes.) */
export async function isGzip(path: string, offset: number, length: number): Promise<boolean> {
  if (length < 2) return false;
  const fh = await open(path, "r");
  try {
    const b = new Uint8Array(2);
    await fh.read(b, 0, 2, offset);
    return b[0] === 0x1f && b[1] === 0x8b;
  } finally {
    await fh.close();
  }
}

/** The path as the flat tree names it: no leading `./` or `/`, no trailing slash, no `.` parts; `..` and empty paths are refused. */
function clean(raw: string, label: string): string {
  const parts: string[] = [];
  for (const p of raw.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") throw new BootfileError("layer_bad_path", `${label} has the path ${JSON.stringify(raw)}, which goes up out of the root with "..": a layer cannot be applied safely.`);
    parts.push(p);
  }
  return parts.join("/");
}

const parentOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

interface Node {
  entry: CpioEntry;
  /** Names that are hard links of one file share a group number. */
  group?: number;
}

function* ancestors(p: string): Generator<string> {
  for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) yield p.slice(0, i);
}

export async function flattenLayers(layers: LayerSource[]): Promise<FlatLayers> {
  const tmp: { dir?: string } = {};
  const handles: { close(): Promise<void> }[] = [];
  const state = new Map<string, Node>();
  let nextGroup = 1;
  try {
    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li]!;
      const label = layer.label;
      // the layer's tar bytes: the range itself, or a decompressed copy of it
      let file = layer.path;
      let start = layer.offset;
      let length = layer.length;
      if (await isGzip(layer.path, layer.offset, layer.length)) {
        tmp.dir ??= await mkdtemp(join(tmpdir(), "oci-bootfile-"));
        file = join(tmp.dir, `layer-${li}.tar`);
        try {
          await pipeline(createReadStream(layer.path, { start: layer.offset, end: layer.offset + layer.length - 1 }), createGunzip(), createWriteStream(file));
        } catch (e) {
          throw new BootfileError("layer_bad_gzip", `${label} could not be decompressed: ${e instanceof Error ? e.message : String(e)}`);
        }
        start = 0;
        length = (await stat(file)).size;
      }
      const fh = await open(file, "r");
      handles.push(fh);
      const entries: { e: TarEntry; path: string }[] = [];
      for await (const e of readTar(fh, start, length)) entries.push({ e, path: clean(e.path, label) });

      // pass 1: whiteouts and opaque directories act on the lower layers only
      const removed = new Set<string>();
      const opaque = new Set<string>();
      for (const { path } of entries) {
        const base = baseOf(path);
        if (base === ".wh..wh..opq") opaque.add(parentOf(path));
        else if (base.startsWith(".wh.") && !base.startsWith(".wh..wh.")) {
          const parent = parentOf(path);
          removed.add(parent === "" ? base.slice(4) : `${parent}/${base.slice(4)}`);
        }
      }
      if (removed.size > 0 || opaque.size > 0) {
        for (const k of [...state.keys()]) {
          let gone = removed.has(k) || opaque.has("");
          if (!gone) for (const a of ancestors(k)) if (removed.has(a) || opaque.has(a)) { gone = true; break; }
          if (gone) state.delete(k);
        }
      }

      // pass 2: add this layer's own entries
      const dataOf = (e: TarEntry): CpioEntry["data"] => {
        if (e.size === 0) return new Uint8Array(0);
        const from = e.dataOffset;
        return {
          size: e.size,
          chunks: () => createReadStream(file, { start: from, end: from + e.size - 1, highWaterMark: READ_CHUNK }),
        };
      };
      for (const { e, path } of entries) {
        const base = baseOf(path);
        if (path === "") continue; // the root itself
        const isWhiteout = base.startsWith(".wh.");
        // every ancestor must be a directory (made when the layers have none; not for a whiteout, which adds nothing)
        for (const a of ancestors(path)) {
          const n = state.get(a);
          if (n === undefined) { if (!isWhiteout) state.set(a, { entry: { path: a, kind: "dir", mode: 0o755, uid: 0, gid: 0, mtime: 0 } }); }
          else if (n.entry.kind !== "dir") throw new BootfileError("layer_bad_path", `${label} puts "${path}" under "${a}", which is a ${n.entry.kind === "symlink" ? "symbolic link" : "file"}, not a directory: a layer cannot be applied safely that way.`);
        }
        if (isWhiteout) continue;
        const prev = state.get(path);
        if (prev !== undefined && prev.entry.kind === "dir" && e.kind !== "dir") {
          for (const k of [...state.keys()]) if (k.startsWith(path + "/")) state.delete(k);
        }
        const common = { path, mode: e.mode & 0o7777, uid: e.uid, gid: e.gid, mtime: e.mtime };
        if (e.kind === "file") state.set(path, { entry: { ...common, kind: "file", data: dataOf(e) } });
        else if (e.kind === "dir") state.set(path, { entry: { ...common, kind: "dir" } });
        else if (e.kind === "symlink") state.set(path, { entry: { ...common, kind: "symlink", target: e.linkname } });
        else if (e.kind === "char" || e.kind === "block") state.set(path, { entry: { ...common, kind: e.kind, major: e.major, minor: e.minor } });
        else if (e.kind === "fifo") state.set(path, { entry: { ...common, kind: "fifo" } });
        else {
          const target = clean(e.linkname, label);
          const t = state.get(target);
          if (t === undefined) throw new BootfileError("layer_bad_link", `${label} has the hard link "${path}" to "${e.linkname}", which is in no layer below it or earlier in it.`);
          if (t.entry.kind !== "file") throw new BootfileError("layer_bad_link", `${label} has the hard link "${path}" to "${e.linkname}", which is not a regular file.`);
          t.group ??= nextGroup++;
          state.set(path, { entry: { ...t.entry, path }, group: t.group });
        }
      }
    }
  } catch (e) {
    for (const h of handles) await h.close().catch(() => {});
    if (tmp.dir) await rm(tmp.dir, { recursive: true, force: true });
    throw e;
  }

  // the walk: sorted by path; of the surviving names of a hard-linked file the first holds the data
  const paths = [...state.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const first = new Map<number, string>();
  const files: CpioEntry[] = [];
  const survivors = new Map<number, number>();
  for (const n of state.values()) if (n.group !== undefined) survivors.set(n.group, (survivors.get(n.group) ?? 0) + 1);
  for (const p of paths) {
    const n = state.get(p)!;
    if (n.group === undefined || (survivors.get(n.group) ?? 0) < 2) { files.push(n.entry); continue; }
    const head = first.get(n.group);
    if (head === undefined) { first.set(n.group, p); files.push(n.entry); continue; }
    const { data: _data, ...rest } = n.entry;
    void _data;
    files.push({ ...rest, kind: "hardlink", target: head });
  }
  return {
    files,
    async close() {
      for (const h of handles) await h.close().catch(() => {});
      if (tmp.dir) await rm(tmp.dir, { recursive: true, force: true });
    },
  };
}
