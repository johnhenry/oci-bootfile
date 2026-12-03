// depmod in TypeScript: the dependency graph and the alias table of a kernel's modules, worked out from the module files themselves.
//
// Why: Debian's `-unsigned` kernel packages ship the `.ko` files and `modules.order`, `modules.builtin` and `modules.builtin.modinfo`, but not `modules.dep` or `modules.alias` (the package
// scripts run `depmod` when the package is installed). A page cannot run `depmod`, so this does what the writer needs of it: it reads each module's `.modinfo` section and builds the same
// data structure (`ModuleTree`) that `parseModules` builds from `modules.dep` and `modules.alias`, so nothing after it changes.
//
// What is read, for each module (an ELF64 little-endian relocatable object, x86-64 or arm64; the reader looks only at section headers, so any other 64-bit little-endian machine reads too):
//   depends=   comma separated names of the modules whose exported symbols this one uses. The kernel's own build (modpost) writes it. These are the dependency edges.
//   alias=     one line per hardware or feature alias ("pci:v00008086d0000100E...", "virtio:d00000001v*", "crypto-crc32c", "fs-ext4"). These become `alias <pattern> <module>` lines.
//   name=      the module's own name; noted when it differs from the file name (the file name is what `depmod` and `modprobe` use, and so is what is used here).
//   softdep=   read and kept (`DepmodResult.softdep`), NOT used: nothing in the writer loads a module because another asked for it softly.
// Everything else in `.modinfo` (license, vermagic, srcversion, parameters) is ignored.
//
// What the real `depmod` does differently: it reads the symbol tables (`__versions` and the exported symbol tables) and links a module to the module that exports each symbol it needs; this
// reads the list modpost already worked out from the same symbols. They agree wherever the kernel was built the usual way; the CI of this repository compares the two on the whole Debian
// amd64 and arm64 module trees (test/depmod-compare.test.ts) and prints every difference it finds.
//
// A dependency is listed as `modules.dep` lists it: every module the module needs, directly or through others (the transitive closure), the nearest first, the deepest last.
// Built-in drivers: `depends=` names only loadable modules, so built-in drivers need nothing here. A module that is named but is not in the directory is noted, and if its name is in
// `modules.builtin` (which Debian ships) it is simply built in and is not noted at all.
// Big-endian and 32-bit modules are refused in words. Pure: no DOM, no Node API.
import { BootfileError } from "./errors.ts";

export const COMPRESSED = /\.(xz|gz|zst)$/;

/** The module name of a file path: its base name without `.ko` and compression suffixes, `-` written `_`. */
export function moduleName(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1).replace(COMPRESSED, "").replace(/\.ko$/, "");
  return base.replace(/-/g, "_");
}

export const normalizeName = (n: string): string => n.replace(/-/g, "_");

/** What the rest of the writer reads: the same structure whether it came from `modules.dep` and `modules.alias` (`parseModules`) or from the module files (`depmod`). */
export interface ModuleTree {
  /** Each module path (as in modules.dep) with the paths of everything it needs (as written there). */
  deps: Map<string, string[]>;
  byName: Map<string, string>;
  builtin: Set<string>;
  /** `alias pattern name` lines: [pattern, module name]. */
  aliases: [string, string][];
}

/** What a module's `.modinfo` section says. */
export interface ModInfo {
  /** `name=`, when there is one. */
  name?: string | undefined;
  /** `depends=`, as module names (written with `_`), in the order given. */
  depends: string[];
  /** Every `alias=`. */
  aliases: string[];
  /** Every `softdep=`, as written ("pre: a b post: c"). Not used. */
  softdeps: string[];
  /** The ELF `e_machine` (62 x86-64, 183 arm64). */
  machine: number;
  /** Whether the file has a `.modinfo` section at all. */
  hasModinfo: boolean;
}

const EM_NAMES: Record<number, string> = { 3: "x86", 40: "arm", 62: "x86-64", 183: "arm64", 243: "riscv" };
const SHT_NOBITS = 8;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function u64(dv: DataView, at: number, what: string): number {
  const v = dv.getBigUint64(at, true);
  if (v > BigInt(MAX_SAFE)) throw new BootfileError("module_bad_elf", `${what} is a number too large to be a position in a file.`);
  return Number(v);
}

/** The `.modinfo` section of a module: the ELF section headers are read, nothing else of the file. `what` names the module in the words of a refusal. */
export function readModinfo(elf: Uint8Array, what = "the module"): ModInfo {
  if (elf.length < 64 || elf[0] !== 0x7f || elf[1] !== 0x45 || elf[2] !== 0x4c || elf[3] !== 0x46) throw new BootfileError("module_not_elf", `${what} is not an ELF file (after unpacking).`);
  if (elf[4] === 1) throw new BootfileError("module_elf32", `${what} is a 32-bit ELF file; only 64-bit modules (x86-64 and arm64) are read.`);
  if (elf[4] !== 2) throw new BootfileError("module_bad_elf", `${what} has an ELF class byte of ${elf[4]}, which is neither 32-bit nor 64-bit.`);
  if (elf[5] === 2) throw new BootfileError("module_big_endian", `${what} is a big-endian ELF file; only little-endian modules (x86-64 and arm64) are read.`);
  if (elf[5] !== 1) throw new BootfileError("module_bad_elf", `${what} has an ELF data-encoding byte of ${elf[5]}, which is neither little nor big endian.`);
  const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  const machine = dv.getUint16(18, true);
  const shoff = u64(dv, 40, `${what}'s section header offset`);
  const shentsize = dv.getUint16(58, true);
  let shnum = dv.getUint16(60, true);
  let shstrndx = dv.getUint16(62, true);
  const empty: ModInfo = { depends: [], aliases: [], softdeps: [], machine, hasModinfo: false };
  if (shoff === 0) return empty; // no section headers: nothing to read
  if (shentsize !== 64) throw new BootfileError("module_bad_elf", `${what} has section headers of ${shentsize} bytes; an ELF64 file has 64.`);
  if (shoff + 64 > elf.length) throw new BootfileError("module_bad_elf", `${what}'s section header table lies outside the file (${EM_NAMES[machine] ?? "machine " + machine}).`);
  // extended numbering: more than 0xff00 sections, or the string table's index does not fit
  if (shnum === 0) shnum = u64(dv, shoff + 32, `${what}'s section count`);
  if (shstrndx === 0xffff) shstrndx = dv.getUint32(shoff + 40, true);
  if (shnum === 0) return empty;
  if (shoff + shnum * 64 > elf.length) throw new BootfileError("module_bad_elf", `${what}'s section header table (${shnum} sections) runs past the end of the file.`);
  if (shstrndx >= shnum) throw new BootfileError("module_bad_elf", `${what}'s section name table is section ${shstrndx} but there are ${shnum} sections.`);
  const header = (i: number): { name: number; type: number; offset: number; size: number } => {
    const at = shoff + i * 64;
    return { name: dv.getUint32(at, true), type: dv.getUint32(at + 4, true), offset: u64(dv, at + 24, `${what}'s section ${i} offset`), size: u64(dv, at + 32, `${what}'s section ${i} size`) };
  };
  const strtab = header(shstrndx);
  if (strtab.type === SHT_NOBITS || strtab.offset + strtab.size > elf.length) throw new BootfileError("module_bad_elf", `${what}'s section name table lies outside the file.`);
  const names = elf.subarray(strtab.offset, strtab.offset + strtab.size);
  const want = new TextEncoder().encode(".modinfo");
  const isModinfo = (nameAt: number): boolean => {
    if (nameAt + want.length >= names.length) return false;
    for (let k = 0; k < want.length; k++) if (names[nameAt + k] !== want[k]) return false;
    return names[nameAt + want.length] === 0;
  };
  let sec: { offset: number; size: number } | undefined;
  for (let i = 1; i < shnum; i++) {
    const h = header(i);
    if (h.type === SHT_NOBITS || !isModinfo(h.name)) continue;
    if (h.offset + h.size > elf.length) throw new BootfileError("module_bad_elf", `${what}'s .modinfo section lies outside the file.`);
    sec = h;
    break;
  }
  if (!sec) return empty;
  const info: ModInfo = { depends: [], aliases: [], softdeps: [], machine, hasModinfo: true };
  const dec = new TextDecoder("utf-8");
  const body = elf.subarray(sec.offset, sec.offset + sec.size);
  for (let from = 0; from < body.length; ) {
    let to = from;
    while (to < body.length && body[to] !== 0) to++;
    if (to > from) {
      const text = dec.decode(body.subarray(from, to));
      const eq = text.indexOf("=");
      if (eq > 0) {
        const key = text.slice(0, eq);
        const value = text.slice(eq + 1);
        if (key === "depends") { for (const d of value.split(",")) if (d !== "") info.depends.push(normalizeName(d)); }
        else if (key === "alias") info.aliases.push(value);
        else if (key === "name") info.name = value;
        else if (key === "softdep") info.softdeps.push(value);
      }
    }
    from = to + 1;
  }
  return info;
}

/** A module file: its path as `modules.dep` writes it (relative to the module directory, with the compression suffix the file has) and its bytes AFTER decompression. */
export interface ModuleFile {
  path: string;
  data: Uint8Array;
}

export interface DepmodOptions {
  /** The text of `modules.builtin` (Debian ships it): a name in it that a module names in `depends=` is built in, so it is not missing. */
  builtin?: string | undefined;
}

export interface DepmodResult {
  tree: ModuleTree;
  /** The graph as `modules.dep` text: `path: dependency dependency ...`, sorted by path. */
  dep: string;
  /** The aliases as `modules.alias` text. */
  alias: string;
  /** The `softdep=` lines as `modules.softdep` text (`softdep <module> pre: ... post: ...`). Read and kept; nothing uses them. */
  softdep: string;
  /** Per module path, what `.modinfo` said. */
  info: Map<string, ModInfo>;
  /** What was odd: a module with no `.modinfo`, a name that differs from its file, a dependency that is neither here nor built in, two files of one name. */
  notes: string[];
}

/**
 * The dependency graph and alias table of these module files. The files are read one at a time (an iterable, or an async one that unpacks each module as it is asked for), and only their
 * `.modinfo` is kept, so a whole kernel's modules need never be in memory together.
 */
export async function depmod(files: Iterable<ModuleFile> | AsyncIterable<ModuleFile>, opts: DepmodOptions = {}): Promise<DepmodResult> {
  const notes: string[] = [];
  const info = new Map<string, ModInfo>();
  for await (const f of files) {
    if (info.has(f.path)) throw new BootfileError("modules_bad_dep", `the module ${JSON.stringify(f.path)} was listed twice.`);
    info.set(f.path, readModinfo(f.data, `the module ${f.path}`));
  }
  if (info.size === 0) throw new BootfileError("modules_bad_dep", "no module files were given to read.");
  const paths = [...info.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const byName = new Map<string, string>();
  for (const p of paths) {
    const name = moduleName(p);
    const other = byName.get(name);
    if (other !== undefined) notes.push(`two files are the module ${name}: ${other} and ${p}; the first is used.`);
    else byName.set(name, p);
    const own = info.get(p)!;
    if (own.name !== undefined && normalizeName(own.name) !== name) notes.push(`the module ${p} says its name is ${own.name}; the file name (${name}) is used, as modprobe does.`);
  }
  const builtin = new Set<string>();
  for (const l of (opts.builtin ?? "").split("\n")) if (l.trim() !== "") builtin.add(moduleName(l.trim()));

  // direct dependencies, by name to path
  const direct = new Map<string, string[]>();
  const missing = new Map<string, string[]>();
  for (const p of paths) {
    const out: string[] = [];
    for (const d of info.get(p)!.depends) {
      const target = byName.get(d);
      if (target === undefined) {
        if (!builtin.has(d)) missing.set(d, [...(missing.get(d) ?? []), p]);
        continue;
      }
      if (target !== p && !out.includes(target)) out.push(target);
    }
    direct.set(p, out);
  }
  for (const [name, by] of missing) notes.push(`${by.length} module${by.length === 1 ? "" : "s"} (${by.slice(0, 2).join(", ")}${by.length > 2 ? ", ..." : ""}) name the module ${name} as a dependency, which is neither in the directory nor built in; left out.`);

  // the transitive closure: the reverse of a depth-first post-order is the order a tool reads back to front to load, nearest first and deepest last
  const deps = new Map<string, string[]>();
  for (const p of paths) {
    const seen = new Set<string>([p]);
    const post: string[] = [];
    const visit = (m: string): void => {
      for (const d of direct.get(m)!) {
        if (seen.has(d)) continue;
        seen.add(d);
        visit(d);
        post.push(d);
      }
    };
    visit(p);
    deps.set(p, post.reverse());
  }

  const aliases: [string, string][] = [];
  const softLines: string[] = [];
  for (const p of paths) {
    const name = moduleName(p);
    const m = info.get(p)!;
    if (!m.hasModinfo) notes.push(`the module ${p} has no .modinfo section; it is taken to need nothing and serve no hardware.`);
    for (const a of m.aliases) aliases.push([a, name]);
    for (const s of m.softdeps) softLines.push(`softdep ${name} ${s}`);
  }
  const dep = paths.map((p) => `${p}:${deps.get(p)!.map((d) => " " + d).join("")}`).join("\n") + "\n";
  const alias = "# Aliases extracted from modules themselves.\n" + aliases.map(([a, n]) => `alias ${a} ${n}`).join("\n") + (aliases.length > 0 ? "\n" : "");
  const softdep = softLines.length > 0 ? "# Soft dependencies extracted from modules themselves.\n" + softLines.join("\n") + "\n" : "";
  return { tree: { deps, byName, builtin, aliases }, dep, alias, softdep, info, notes };
}
