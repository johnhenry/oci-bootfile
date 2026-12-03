// Kernel modules for the initramfs. A distribution kernel keeps most drivers (network cards, disk controllers, file systems) as loadable modules, and the root file system here is
// the initramfs, so a machine boots with no network card and no disk until the init loads the module that drives it. This module reads a kernel's module directory
// (`/lib/modules/<release>`: `modules.dep` and the `.ko` files, plain or compressed), picks the modules asked for together with everything they depend on, unpacks them to plain `.ko`
// files (the init's busybox then needs no decompression support) and describes what the init script has to do: which modules to load, in which order, and which hardware
// (by `modalias`) makes a module worth loading.
//
// Inputs and what they must hold: EITHER a prepared `modules.dep` (what `depmod` writes; with `modules.alias`, which says which hardware a module serves) OR nothing but the list of module
// files, in which case the TypeScript depmod (depmod.ts) reads each module's `.modinfo` and works out the same graph and alias table. Debian's `-unsigned` kernel packages ship the files
// and `modules.builtin` but no `modules.dep`, which is why the second way exists: a page cannot run `depmod`. `modules.builtin` is read when present (a module that is built into the kernel
// needs nothing and is not an error when asked for or named as a dependency). Files may be `.ko`, `.ko.xz` (decoded here, see xz.ts) or `.ko.gz`; `.ko.zst` is refused in words.
//
// The order modules are loaded in is worked out here from the dependency lists, not taken from the order of a line in `modules.dep` (which tools read back to front): a module's
// dependencies come before it. Soft dependencies (`modules.softdep`) and module parameters are not read.
import type { CpioEntry } from "./cpio.ts";
import { COMPRESSED, depmod, moduleName, normalizeName } from "./depmod.ts";
import type { ModuleTree } from "./depmod.ts";
import { BootfileError } from "./errors.ts";
import type { ModuleScript } from "./init.ts";
import { xzDecode } from "./xz.ts";

/** What the caller supplies: a kernel's module directory, read through `read`. Nothing is bundled or downloaded. */
export interface ModuleSource {
  /** The kernel release, the name of the directory under /lib/modules ("6.12.117+deb13-amd64"). */
  release: string;
  /** The text of a prepared `modules.dep`. Absent: the dependencies and aliases are worked out from the module files by the TypeScript depmod (depmod.ts), which needs `files`. */
  dep?: string | undefined;
  /** The module files, as paths relative to the module directory ("kernel/drivers/net/virtio_net.ko.xz"): every `.ko`, `.ko.xz` or `.ko.gz` in it. Needed when `dep` is absent, ignored when it is given. */
  files?: string[] | undefined;
  /** The text of `modules.alias` (optional; used with a prepared `modules.dep`; without `dep` the aliases come from the modules themselves). */
  alias?: string | undefined;
  /** The text of `modules.builtin` (optional; Debian's kernel packages ship it): names of drivers built into the kernel, which need no module. */
  builtin?: string | undefined;
  /** The bytes of a module file, `path` being as `modules.dep` writes it ("kernel/drivers/net/virtio_net.ko.xz"). */
  read(path: string): Promise<Uint8Array>;
}

export interface ModuleRequest {
  /** Modules to load whatever the hardware (by name; `-` and `_` are the same). A name the kernel does not have is an error. */
  load?: string[] | undefined;
  /** Modules to load when a device they serve is present (needs `modules.alias`). A name the kernel does not have is an error. */
  autoload?: string[] | undefined;
  /** Like `load` and `autoload`, but a name the kernel does not have is only noted (the library's own default sets: one kernel has no e1000, another has no virtio_scsi). */
  optionalLoad?: string[] | undefined;
  optionalAutoload?: string[] | undefined;
}

export interface ModulePlan {
  release: string;
  /** Entries for the cpio archive: `<dir>/modules/<release>/<path>.ko` files, the `modules.dep` and `modules.alias` of the modules included, and `modules.builtin`. */
  entries(libDir: string, mtime: number): CpioEntry[];
  /** The modules' files as written (decompressed): path, size. */
  files: { path: string; name: string; size: number }[];
  /** Unpacked bytes of all module files. */
  bytes: number;
  script: ModuleScript;
  notes: string[];
}

/** The most unpacked module bytes accepted (the initramfs lives in RAM). */
export const MAX_MODULE_BYTES = 192 * 1024 * 1024;

/** Network cards: the virtual ones QEMU and cloud hosts present, and the common Intel and Realtek ones. */
export const DEFAULT_NIC_MODULES = ["virtio_net", "e1000", "e1000e", "igb", "igc", "ixgbe", "r8169"];
/** Disk controllers and the buses a USB stick sits on, for the data partition (virtio_blk is the one proved in CI). */
export const DEFAULT_STORAGE_MODULES = ["virtio_blk", "virtio_scsi", "nvme", "ahci", "ata_piix", "ata_generic", "sd_mod", "xhci_pci", "ehci_pci", "usb_storage", "uas"];

const SAFE_PATH = /^[A-Za-z0-9_.+@,/-]+$/;
const SAFE_PATTERN = /^[A-Za-z0-9_.+@,:*?[\]-]+$/;
export { moduleName, normalizeName };
export type { ModuleTree };

/** The text of a prepared `modules.dep` (and `modules.alias`, `modules.builtin`) as the structure the rest reads. */
export function parseModules(src: { dep: string; alias?: string | undefined; builtin?: string | undefined }): ModuleTree {
  const deps = new Map<string, string[]>();
  const byName = new Map<string, string>();
  for (const raw of src.dep.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const i = line.indexOf(":");
    if (i <= 0) throw new BootfileError("modules_bad_dep", `modules.dep has a line that is not "path: dependencies": ${JSON.stringify(line.slice(0, 80))}.`);
    const path = line.slice(0, i);
    const need = line.slice(i + 1).split(/\s+/).filter((x) => x !== "");
    deps.set(path, need);
    const name = moduleName(path);
    if (!byName.has(name)) byName.set(name, path);
  }
  if (deps.size === 0) throw new BootfileError("modules_bad_dep", "modules.dep lists no module. It is the index depmod writes; run depmod on the module directory first.");
  const builtin = new Set<string>();
  for (const l of (src.builtin ?? "").split("\n")) if (l.trim() !== "") builtin.add(moduleName(l.trim()));
  const aliases: [string, string][] = [];
  for (const l of (src.alias ?? "").split("\n")) {
    // the module is the last word; what comes before it is the alias, which a few modules write with spaces in it ("platform: mt8365_mt6357"), as depmod copies it
    const m = /^alias\s+(\S.*?)\s+(\S+)\s*$/.exec(l);
    if (m) aliases.push([m[1]!, normalizeName(m[2]!)]);
  }
  return { deps, byName, builtin, aliases };
}

/** `path` and everything it needs, dependencies first (a depth-first walk over the dependency lists; a cycle is cut where it closes). */
export function loadOrder(tree: ModuleTree, path: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (p: string): void => {
    if (seen.has(p)) return;
    seen.add(p);
    const need = tree.deps.get(p);
    if (need === undefined) throw new BootfileError("modules_bad_dep", `modules.dep names the dependency "${p}" but has no line for it.`);
    for (const d of need) visit(d);
    out.push(p);
  };
  visit(path);
  return out;
}

const plainPath = (p: string): string => p.replace(COMPRESSED, "");

async function unpack(src: ModuleSource, path: string): Promise<Uint8Array> {
  const data = await src.read(path);
  if (path.endsWith(".zst")) {
    throw new BootfileError("module_zstd", `the module ${path} is compressed with zstd, which this version cannot read. Unpack the module directory with the kernel package's own tools (zstd -d on each file, then depmod) or use a kernel whose modules are .ko, .ko.xz or .ko.gz.`);
  }
  if (path.endsWith(".xz")) return xzDecode(data);
  if (path.endsWith(".gz")) {
    if (typeof DecompressionStream === "undefined") throw new BootfileError("no_gzip", `the module ${path} is gzip compressed and this environment has no DecompressionStream.`);
    const s = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  return data;
}

/** Pick the modules, read and unpack them, and describe the init script's part. */
export async function planModules(src: ModuleSource, req: ModuleRequest): Promise<ModulePlan> {
  if (!/^[A-Za-z0-9_.+-]+$/.test(src.release)) throw new BootfileError("modules_bad_release", `the kernel release ${JSON.stringify(src.release)} must be letters, digits and . _ + - only.`);
  const notes: string[] = [];
  let tree: ModuleTree;
  if (src.dep !== undefined) {
    tree = parseModules({ dep: src.dep, alias: src.alias, builtin: src.builtin });
  } else {
    // no prepared index: read every module's .modinfo and work the graph out here (one file at a time, so the whole kernel's modules are never in memory together)
    const files = src.files;
    if (files === undefined || files.length === 0) throw new BootfileError("modules_no_index", "the module directory has no modules.dep and no list of module files, so there is nothing to work the dependencies out from. Give `files` (every .ko, .ko.xz or .ko.gz in it) or a prepared modules.dep.");
    const unpacked = (async function* () {
      for (const path of files) yield { path, data: await unpack(src, path) };
    })();
    const r = await depmod(unpacked, { builtin: src.builtin });
    tree = r.tree;
    notes.push(`no modules.dep was given: the dependencies and aliases were read from the ${r.info.size} modules' own .modinfo sections (${r.tree.aliases.length} aliases).`);
    notes.push(...r.notes.slice(0, 20));
    if (r.notes.length > 20) notes.push(`... and ${r.notes.length - 20} more notes from reading the modules.`);
  }
  const included = new Map<string, string>(); // path -> name, in load order
  const chains = new Map<string, string[]>(); // name -> unpacked paths, dependencies first
  const resolve = (names: string[] | undefined, optional: boolean, why: string): string[] => {
    const ok: string[] = [];
    for (const raw of names ?? []) {
      const name = normalizeName(raw);
      if (!/^[A-Za-z0-9_]+$/.test(name)) throw new BootfileError("modules_bad_name", `the module name ${JSON.stringify(raw)} must be letters, digits, "_" and "-" only.`);
      const path = tree.byName.get(name);
      if (path === undefined) {
        if (tree.builtin.has(name)) { notes.push(`module ${name} is built into the kernel; nothing to add.`); continue; }
        if (optional) { notes.push(`module ${name} (${why}) is not in this kernel's module directory; left out.`); continue; }
        throw new BootfileError("module_missing", `the module "${name}" is not in this kernel's modules.dep (release ${src.release}) and is not built in. Check the name (the file is usually ${name}.ko or ${name.replace(/_/g, "-")}.ko).`);
      }
      const order = loadOrder(tree, path);
      for (const p of order) if (!included.has(p)) included.set(p, moduleName(p));
      chains.set(name, order.map(plainPath));
      ok.push(name);
    }
    return ok;
  };
  const load = [...new Set([...resolve(req.optionalLoad, true, "load"), ...resolve(req.load, false, "load")])];
  const autoloadNames = [...new Set([...resolve(req.optionalAutoload, true, "load when its hardware is present"), ...resolve(req.autoload, false, "load when its hardware is present")])];
  // one chain per name is enough; a name given twice (load and autoload) stays in both lists

  for (const p of included.keys()) {
    if (!SAFE_PATH.test(p) || p.startsWith("/") || p.includes("..")) throw new BootfileError("modules_bad_dep", `the module path ${JSON.stringify(p)} in modules.dep has characters this version does not carry (letters, digits and . _ + @ , / - only) or is not relative.`);
  }

  // the hardware each autoloaded module serves
  const autoload: { name: string; patterns: string[] }[] = [];
  for (const name of autoloadNames) {
    const patterns: string[] = [];
    let skipped = 0;
    for (const [pat, mod] of tree.aliases) {
      if (mod !== name) continue;
      if (SAFE_PATTERN.test(pat)) patterns.push(pat); else skipped++;
    }
    if (skipped > 0) notes.push(`module ${name}: ${skipped} alias patterns have characters this version does not carry and were left out.`);
    if (patterns.length === 0) notes.push(src.alias === undefined ? `module ${name} cannot be loaded by hardware: no modules.alias was given.` : `module ${name} has no alias in modules.alias, so it is never loaded by hardware.`);
    else autoload.push({ name, patterns: [...new Set(patterns)] });
  }

  // read and unpack
  const files: ModulePlan["files"] = [];
  const data = new Map<string, Uint8Array>();
  let bytes = 0;
  for (const [path, name] of included) {
    const d = await unpack(src, path);
    bytes += d.length;
    if (bytes > MAX_MODULE_BYTES) throw new BootfileError("modules_too_big", `the modules asked for unpack to more than ${MAX_MODULE_BYTES} bytes; ask for fewer.`);
    if (d.length < 4 || d[0] !== 0x7f || d[1] !== 0x45 || d[2] !== 0x4c || d[3] !== 0x46) throw new BootfileError("module_not_elf", `the module ${path} is not an ELF file after unpacking.`);
    data.set(path, d);
    files.push({ path: plainPath(path), name, size: d.length });
  }

  // the index files of the subset
  const depText = [...included.keys()].map((p) => `${plainPath(p)}:${tree.deps.get(p)!.map((d) => " " + plainPath(d)).join("")}`).join("\n") + "\n";
  const includedNames = new Set(included.values());
  const aliasText = tree.aliases.filter(([, m]) => includedNames.has(m)).map(([p, m]) => `alias ${p} ${m}`).join("\n");
  const builtinText = src.builtin;

  const enc = new TextEncoder();
  const script: ModuleScript = {
    dir: `/lib/modules/${src.release}`,
    load,
    chains: [...chains].filter(([n]) => load.includes(n) || autoload.some((a) => a.name === n)),
    autoload,
  };
  return {
    release: src.release,
    files,
    bytes,
    script,
    notes,
    entries(libDir, mtime) {
      const base = `${libDir}/modules/${src.release}`;
      const f = (path: string, d: Uint8Array): CpioEntry => ({ path: `${base}/${path}`, kind: "file", mode: 0o644, uid: 0, gid: 0, mtime, data: d });
      const e: CpioEntry[] = [...included.keys()].map((p) => f(plainPath(p), data.get(p)!));
      e.push(f("modules.dep", enc.encode(depText)));
      if (aliasText !== "") e.push(f("modules.alias", enc.encode(aliasText + "\n")));
      if (builtinText !== undefined && builtinText !== "") e.push(f("modules.builtin", enc.encode(builtinText)));
      return e;
    },
  };
}
