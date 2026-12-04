// The kernel bundle: one archive per architecture that holds what a bootable file needs besides the image: a kernel, a boot loader, a static busybox and a kernel module tree already
// reduced to the drivers the file needs. The pipeline in `.github/workflows/publish-bundle.yml` writes it (`scripts/make-bundle.mjs`); this file is the reader: the manifest's schema, a strict
// parser of it, a reader of the archive that checks every file against the manifest, and the step that turns what it read into the inputs `createBootDisk` takes (`kernel`, `loader`,
// `busybox`, `modules`). Pure TypeScript: no DOM, no Node API; the archive is a plain (uncompressed) ustar `tar`, held in memory once.
//
// What the archive holds, for each architecture it serves (a bundle may serve one or both; the published ones serve one each):
//   manifest.json                          the manifest, FIRST in the archive
//   <arch>/vmlinuz                         the kernel with the EFI stub (an x86-64 bzImage, an arm64 Image)
//   <arch>/systemd-boot.efi                systemd-boot's EFI binary (BOOTX64.EFI / BOOTAA64.EFI on the disk)
//   <arch>/busybox                         a static busybox (the init helper), with the applets the init needs (mke2fs among them)
//   <arch>/modules/<release>/...           the module tree reduced to the network card set, the storage set and ext2/ext4 with their dependencies, as `.ko`, `.ko.xz` or `.ko.gz`
//   <arch>/modules/<release>/modules.dep, modules.alias, modules.builtin     the indexes (`modules.dep`, `modules.alias`) or absent (the TypeScript depmod then works them out)
//   licences/<name>                         licence texts the manifest refers to
// `<arch>` is `x86_64` or `aarch64` (the writer's own names, `BootArch`).
import { ARCHES } from "./arch.ts";
import type { BootArch } from "./arch.ts";
import { BootfileError } from "./errors.ts";
import type { ModuleSource } from "./modules.ts";

export const BUNDLE_SCHEMA = "oci-bootfile.bundle/1";
/** Everything in the archive but the manifest, summed, may not pass this (the archive is held in memory). */
export const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
export const MAX_BUNDLE_FILES = 20_000;

/** The kinds of file a bundle holds. */
export type BundleFileRole = "kernel" | "loader" | "busybox" | "module" | "modules.dep" | "modules.alias" | "modules.builtin" | "licence";

/** A distribution package a file came from. */
export interface BundlePackage {
  name: string;
  version: string;
  /** The package's architecture as its distribution names it ("amd64", "arm64", "all"). */
  arch: string;
  /** The source package ("linux", "systemd", "busybox") and its version, so the licence obligations can be met by pointing at the source. */
  source: string;
  sourceVersion: string;
  /** SPDX licence expression of the package ("GPL-2.0-only", "GPL-2.0-only AND LGPL-2.1-or-later"). */
  licence: string;
  /** Where the package came from (a URL of the distribution's archive) and the sha256 of the package file the pipeline unpacked. */
  origin?: string;
  sha256?: string;
}

export interface BundleFile {
  /** Path in the archive, relative, no `..`, no leading slash. */
  path: string;
  size: number;
  /** Lower case hex sha256 of the file's bytes. */
  sha256: string;
  role: BundleFileRole;
  arch?: BootArch;
  /** The name of the entry of `packages` the file came from. */
  package?: string;
  /** SPDX licence expression of this file when it differs from its package's. */
  licence?: string;
}

export interface BundleArch {
  /** Path of each file (they are all listed in `files`). */
  kernel: string;
  loader: string;
  busybox: string;
  modules: {
    /** The kernel release, the directory name under `/lib/modules` ("6.12.117+deb13-amd64"). */
    release: string;
    /** The directory of the tree in the archive ("x86_64/modules/6.12.117+deb13-amd64"), without a trailing slash. */
    dir: string;
    dep?: string;
    alias?: string;
    builtin?: string;
  };
}

export interface BundleManifest {
  schema: typeof BUNDLE_SCHEMA;
  /** The bundle's own version ("2026.12.1"): what the pipeline calls this build. */
  version: string;
  /** ISO 8601 UTC time of the build (the pipeline uses the time of its package snapshot, so a rebuild is byte for byte the same). */
  createdAt: string;
  /** Who made it: the repository and the commit and run that did. */
  publisher: { repository: string; revision: string; run?: string };
  packages: BundlePackage[];
  arches: Partial<Record<BootArch, BundleArch>>;
  files: BundleFile[];
}

const ROLES: readonly BundleFileRole[] = ["kernel", "loader", "busybox", "module", "modules.dep", "modules.alias", "modules.builtin", "licence"];
const SHA = /^[0-9a-f]{64}$/;
const bad = (m: string): never => { throw new BootfileError("bundle_manifest", `the kernel bundle's manifest is not usable: ${m}`); };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, what: string, max = 300): string => (typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v : bad(`${what} must be a short text`));
const optStr = (v: unknown, what: string, max = 600): string | undefined => (v === undefined ? undefined : str(v, what, max));

/** A path in the archive: relative, plain, at most 400 characters. */
export function checkBundlePath(p: unknown, what: string): string {
  const s = str(p, what, 400);
  if (s.startsWith("/") || s.endsWith("/") || /\\/.test(s) || s.split("/").some((x) => x === "" || x === "." || x === "..")) bad(`${what} (${JSON.stringify(s.slice(0, 80))}) must be a plain relative path`);
  return s;
}

/** Lower case hex sha256 of `bytes` (Web Crypto: the archive is hashed whole, once). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let s = "";
  for (const b of d) s += b.toString(16).padStart(2, "0");
  return s;
}

/**
 * The manifest from its text, every field checked: a manifest that is not exactly what this reader understands is refused in words, never guessed at. Nothing here looks at the archive;
 * `readBundle` compares the two.
 */
export function parseBundleManifest(text: string): BundleManifest {
  if (text.length > MAX_MANIFEST_BYTES) bad(`it is larger than ${MAX_MANIFEST_BYTES} bytes`);
  let j: unknown;
  try { j = JSON.parse(text); } catch (e) { return bad(`it is not JSON (${e instanceof Error ? e.message : String(e)})`); }
  if (!isObj(j)) return bad("it is not an object");
  if (j.schema !== BUNDLE_SCHEMA) bad(`its schema is ${JSON.stringify(typeof j.schema === "string" ? j.schema.slice(0, 60) : j.schema)}, not ${BUNDLE_SCHEMA}: this version of the reader cannot read it (a newer bundle needs a newer reader)`);
  const version = str(j.version, "version", 60);
  const createdAt = str(j.createdAt, "createdAt", 40);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(createdAt)) bad("createdAt must be an ISO 8601 UTC time such as 2026-12-03T10:00:00Z");
  if (!isObj(j.publisher)) bad("publisher is missing");
  const pub = j.publisher as Record<string, unknown>;
  const publisher = { repository: str(pub.repository, "publisher.repository", 100), revision: str(pub.revision, "publisher.revision", 80), ...(pub.run !== undefined ? { run: str(pub.run, "publisher.run", 300) } : {}) };
  if (!Array.isArray(j.packages) || j.packages.length === 0 || j.packages.length > 200) bad("packages must be a list of 1 to 200 entries (every file's source package is named)");
  const packages: BundlePackage[] = (j.packages as unknown[]).map((p, i) => {
    if (!isObj(p)) return bad(`packages[${i}] is not an object`);
    const o = p;
    const origin = optStr(o.origin, `packages[${i}].origin`, 500);
    const sha = o.sha256 === undefined ? undefined : typeof o.sha256 === "string" && SHA.test(o.sha256) ? o.sha256 : bad(`packages[${i}].sha256 must be 64 lower case hex digits`);
    return {
      name: str(o.name, `packages[${i}].name`, 120),
      version: str(o.version, `packages[${i}].version`, 120),
      arch: str(o.arch, `packages[${i}].arch`, 20),
      source: str(o.source, `packages[${i}].source`, 120),
      sourceVersion: str(o.sourceVersion, `packages[${i}].sourceVersion`, 120),
      licence: str(o.licence, `packages[${i}].licence`, 200),
      ...(origin !== undefined ? { origin } : {}),
      ...(sha !== undefined ? { sha256: sha } : {}),
    };
  });
  const names = new Set<string>();
  for (const p of packages) {
    if (names.has(p.name)) bad(`the package ${p.name} is listed twice`);
    names.add(p.name);
  }
  if (!Array.isArray(j.files) || j.files.length === 0 || j.files.length > MAX_BUNDLE_FILES) bad(`files must be a list of 1 to ${MAX_BUNDLE_FILES} entries`);
  const files: BundleFile[] = (j.files as unknown[]).map((f, i) => {
    if (!isObj(f)) return bad(`files[${i}] is not an object`);
    const o = f;
    const path = checkBundlePath(o.path, `files[${i}].path`);
    if (path === "manifest.json") bad("files lists manifest.json itself (a manifest cannot carry its own checksum)");
    if (!Number.isInteger(o.size) || (o.size as number) < 0 || (o.size as number) > MAX_BUNDLE_BYTES) bad(`files[${i}] (${path}) has a size that is not a whole number of bytes up to ${MAX_BUNDLE_BYTES}`);
    if (typeof o.sha256 !== "string" || !SHA.test(o.sha256)) bad(`files[${i}] (${path}) has no sha256 of 64 lower case hex digits`);
    if (typeof o.role !== "string" || !ROLES.includes(o.role as BundleFileRole)) bad(`files[${i}] (${path}) has the role ${JSON.stringify(o.role)}; the roles are ${ROLES.join(", ")}`);
    let arch: BootArch | undefined;
    if (o.arch !== undefined) {
      if (o.arch !== "x86_64" && o.arch !== "aarch64") bad(`files[${i}] (${path}) names the architecture ${JSON.stringify(o.arch)}; it is x86_64 or aarch64`);
      arch = o.arch as BootArch;
    }
    const pkg = optStr(o.package, `files[${i}].package`, 120);
    if (pkg !== undefined && !names.has(pkg)) bad(`files[${i}] (${path}) names the package ${pkg}, which packages does not list`);
    const licence = optStr(o.licence, `files[${i}].licence`, 200);
    if (o.role !== "licence" && pkg === undefined && licence === undefined) bad(`files[${i}] (${path}) names neither a package nor a licence: every file must say where it came from and under what licence`);
    return { path, size: o.size as number, sha256: o.sha256 as string, role: o.role as BundleFileRole, ...(arch ? { arch } : {}), ...(pkg !== undefined ? { package: pkg } : {}), ...(licence !== undefined ? { licence } : {}) };
  });
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) bad(`the file ${f.path} is listed twice`);
    seen.add(f.path);
  }
  if (!isObj(j.arches) || Object.keys(j.arches).length === 0) bad("arches lists no architecture");
  const arches: Partial<Record<BootArch, BundleArch>> = {};
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const [k, v] of Object.entries(j.arches as Record<string, unknown>)) {
    if (k !== "x86_64" && k !== "aarch64") bad(`arches has ${JSON.stringify(k.slice(0, 20))}; the architectures are x86_64 and aarch64`);
    const arch = k as BootArch;
    if (!isObj(v)) return bad(`arches.${k} is not an object`);
    const need = (key: string, role: BundleFileRole): string => {
      const p = checkBundlePath(v[key], `arches.${k}.${key}`);
      const f = byPath.get(p);
      if (!f) bad(`arches.${k}.${key} names ${p}, which files does not list`);
      if (f!.role !== role) bad(`arches.${k}.${key} names ${p}, whose role is ${f!.role}, not ${role}`);
      if (f!.arch !== undefined && f!.arch !== arch) bad(`${p} is marked for ${f!.arch} but arches.${k} uses it`);
      return p;
    };
    if (!isObj(v.modules)) return bad(`arches.${k}.modules is missing`);
    const m = v.modules;
    const dir = checkBundlePath(m.dir, `arches.${k}.modules.dir`);
    const release = str(m.release, `arches.${k}.modules.release`, 100);
    if (!/^[A-Za-z0-9._+~-]+$/.test(release)) bad(`arches.${k}.modules.release ${JSON.stringify(release)} must be a kernel release such as 6.12.117+deb13-amd64`);
    const opt = (key: "dep" | "alias" | "builtin", role: BundleFileRole): string | undefined => {
      if (m[key] === undefined) return undefined;
      const p = checkBundlePath(m[key], `arches.${k}.modules.${key}`);
      const f = byPath.get(p);
      if (!f || f.role !== role) bad(`arches.${k}.modules.${key} names ${p}, which is not a file of role ${role} in files`);
      if (!p.startsWith(dir + "/")) bad(`arches.${k}.modules.${key} (${p}) is not inside the module directory ${dir}`);
      return p;
    };
    const dep = opt("dep", "modules.dep");
    const alias = opt("alias", "modules.alias");
    const builtin = opt("builtin", "modules.builtin");
    arches[arch] = { kernel: need("kernel", "kernel"), loader: need("loader", "loader"), busybox: need("busybox", "busybox"), modules: { release, dir, ...(dep ? { dep } : {}), ...(alias ? { alias } : {}), ...(builtin ? { builtin } : {}) } };
  }
  for (const f of files) {
    if (f.role === "module" && ![...Object.values(arches)].some((a) => f.path.startsWith(a!.modules.dir + "/"))) bad(`the module ${f.path} is outside every architecture's module directory`);
  }
  return { schema: BUNDLE_SCHEMA, version, createdAt, publisher, packages, arches, files };
}

// ───────────────────────────── the archive ─────────────────────────────

const BLOCK = 512;
const dec = new TextDecoder("utf-8", { fatal: true });
const field = (h: Uint8Array, at: number, n: number): string => {
  let e = at;
  while (e < at + n && h[e] !== 0) e++;
  return dec.decode(h.subarray(at, e));
};
const octal = (h: Uint8Array, at: number, n: number): number => {
  const t = field(h, at, n).trim();
  if (t === "") return 0;
  if (!/^[0-7]+$/.test(t)) throw new BootfileError("bundle_archive", `the kernel bundle is not a tar archive this reader understands (a size or mode field holds ${JSON.stringify(t.slice(0, 16))}).`);
  return parseInt(t, 8);
};

/** The regular files of a ustar/GNU/pax archive by path, as views into `tar` (nothing is copied). Links, devices and every other kind of member are refused: a bundle holds files. */
export function untarFiles(tar: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  let p = 0;
  let longName: string | undefined;
  let paxPath: string | undefined;
  while (p + BLOCK <= tar.length) {
    const h = tar.subarray(p, p + BLOCK);
    if (h.every((b) => b === 0)) break;
    p += BLOCK;
    let size: number;
    let name: string;
    try {
      size = octal(h, 124, 12);
      name = field(h, 0, 100);
      const prefix = field(h, 345, 155);
      if (prefix && field(h, 257, 5) === "ustar") name = prefix + "/" + name;
    } catch (e) {
      if (e instanceof BootfileError) throw e;
      throw new BootfileError("bundle_archive", "the kernel bundle has a file name that is not UTF-8 text.");
    }
    if (p + size > tar.length) throw new BootfileError("bundle_archive", `the kernel bundle ends inside a file (${name || "a member"}): it was cut short.`);
    const data = tar.subarray(p, p + size);
    p += size + ((BLOCK - (size % BLOCK)) % BLOCK);
    const type = h[156]!;
    if (type === 0x4c) { longName = dec.decode(data).replace(/\0.*$/s, ""); continue; } // GNU long name
    if (type === 0x78) { // pax extended header: only `path` is read
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(dec.decode(data));
      if (m) paxPath = m[1];
      continue;
    }
    if (type === 0x67) continue; // pax global header
    const path = paxPath ?? longName ?? name;
    longName = undefined;
    paxPath = undefined;
    if (type === 0x35) continue; // a directory
    if (type !== 0 && type !== 0x30) throw new BootfileError("bundle_archive", `the kernel bundle has a member ${JSON.stringify(path.slice(0, 80))} that is not a plain file (type ${JSON.stringify(String.fromCharCode(type))}); a bundle holds files only, no links or devices.`);
    const clean = path.replace(/^\.\//, "");
    if (clean.startsWith("/") || clean.split("/").some((x) => x === ".." || x === "")) throw new BootfileError("bundle_archive", `the kernel bundle has a member with an unsafe path (${JSON.stringify(clean.slice(0, 80))}).`);
    if (out.has(clean)) throw new BootfileError("bundle_archive", `the kernel bundle holds ${clean} twice.`);
    out.set(clean, data);
    if (out.size > MAX_BUNDLE_FILES + 1) throw new BootfileError("bundle_archive", `the kernel bundle has more than ${MAX_BUNDLE_FILES} files.`);
  }
  return out;
}

/** What `readBundle` hands to the writer for one architecture, with where it all came from. */
export interface BundleParts {
  arch: BootArch;
  kernel: Uint8Array;
  loader: Uint8Array;
  busybox: Uint8Array;
  /** The kernel's module directory; absent when the bundle carries no module (a kernel with its drivers built in: the writer then says so in its notes). */
  modules?: ModuleSource | undefined;
  release: string;
  /** What this architecture's files came from: package, version, source, licence. */
  packages: BundlePackage[];
}

export interface Bundle {
  manifest: BundleManifest;
  /** The architectures this bundle can make a file for. */
  arches: BootArch[];
  /** The writer's inputs for `arch`; refuses in words when the bundle has none for it. */
  parts(arch: BootArch): BundleParts;
  /** Every file's licence and package, as lines for a person ("kernel: linux-image-... 6.12.117-1 (source linux 6.12.117-1), GPL-2.0-only"). */
  sources(arch?: BootArch): string[];
}

const toHex = (d: string): string => d.replace(/^sha256:/, "");

/**
 * Read a bundle archive: the manifest first, then every listed file compared with its size and sha256, and the archive compared with the list (a file the manifest does not name is refused:
 * nothing unlisted goes into a bootable file). Rejects with a `BootfileError` coded `bundle_archive`, `bundle_manifest`, `bundle_missing_file`, `bundle_size`, `bundle_checksum`, `bundle_unlisted_file`
 * or `bundle_digest`. `expectSha256` is the pin of the whole archive (an OCI layer digest, "sha256:..." or bare hex), checked first.
 */
export async function readBundle(bytes: Uint8Array, opts: { expectSha256?: string } = {}): Promise<Bundle> {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new BootfileError("bundle_archive", `the kernel bundle is larger than ${MAX_BUNDLE_BYTES} bytes, more than this reader takes.`);
  if (opts.expectSha256 !== undefined && (await sha256Hex(bytes)) !== toHex(opts.expectSha256)) {
    throw new BootfileError("bundle_digest", "the kernel bundle is not the one expected (its sha256 differs from the pinned one). Nothing was used from it.");
  }
  const members = untarFiles(bytes);
  const mf = members.get("manifest.json");
  if (!mf) throw new BootfileError("bundle_archive", "the kernel bundle has no manifest.json, so nothing in it can be checked. Nothing was used from it.");
  const manifest = parseBundleManifest(new TextDecoder().decode(mf));
  const listed = new Set<string>();
  for (const f of manifest.files) {
    listed.add(f.path);
    const d = members.get(f.path);
    if (!d) throw new BootfileError("bundle_missing_file", `the kernel bundle's manifest lists ${f.path}, which the archive does not hold.`);
    if (d.length !== f.size) throw new BootfileError("bundle_size", `${f.path} in the kernel bundle is ${d.length} bytes but the manifest says ${f.size}. Nothing was used from it.`);
    if ((await sha256Hex(d)) !== f.sha256) throw new BootfileError("bundle_checksum", `${f.path} in the kernel bundle does not match the checksum in its manifest (it was changed or damaged). Nothing was used from it.`);
  }
  for (const p of members.keys()) {
    if (p !== "manifest.json" && !listed.has(p)) throw new BootfileError("bundle_unlisted_file", `the kernel bundle holds ${p}, which its manifest does not list. A file nobody vouched for is not used.`);
  }
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  const pkgs = new Map(manifest.packages.map((p) => [p.name, p]));
  const arches = (Object.keys(manifest.arches) as BootArch[]).sort();

  const parts = (arch: BootArch): BundleParts => {
    const a = manifest.arches[arch];
    if (!a) throw new BootfileError("bundle_no_arch", `the kernel bundle (version ${manifest.version}) has no files for ${ARCHES[arch].words}; it serves ${arches.map((x) => ARCHES[x].words).join(" and ")}.`);
    const get = (p: string): Uint8Array => members.get(p)!;
    const prefix = a.modules.dir + "/";
    const moduleFiles = manifest.files.filter((f) => f.role === "module" && f.path.startsWith(prefix)).map((f) => f.path.slice(prefix.length));
    const text = (p: string | undefined): string | undefined => (p === undefined ? undefined : new TextDecoder().decode(get(p)));
    const ownPaths = [a.kernel, a.loader, a.busybox, ...manifest.files.filter((f) => f.role !== "licence" && f.path.startsWith(prefix)).map((f) => f.path)];
    const used = new Set<BundlePackage>();
    for (const p of ownPaths) {
      const pk = byPath.get(p)?.package;
      if (pk) used.add(pkgs.get(pk)!);
    }
    const modules: ModuleSource = {
      release: a.modules.release,
      files: moduleFiles,
      dep: text(a.modules.dep),
      alias: text(a.modules.alias),
      builtin: text(a.modules.builtin),
      read: async (path: string) => {
        const d = members.get(prefix + path);
        if (!d || byPath.get(prefix + path)?.role !== "module") throw new BootfileError("bundle_missing_file", `the kernel bundle has no module ${path}.`);
        return d;
      },
    };
    const hasModules = moduleFiles.length > 0 || a.modules.dep !== undefined;
    return { arch, kernel: get(a.kernel), loader: get(a.loader), busybox: get(a.busybox), ...(hasModules ? { modules } : {}), release: a.modules.release, packages: [...used] };
  };
  return {
    manifest,
    arches,
    parts,
    sources(only) {
      const out: string[] = [];
      for (const arch of only ? arches.filter((x) => x === only) : arches) {
        const a = manifest.arches[arch]!;
        for (const [label, p] of [["kernel", a.kernel], ["boot loader", a.loader], ["init helper", a.busybox]] as const) {
          const f = byPath.get(p)!;
          const pk = f.package ? pkgs.get(f.package) : undefined;
          out.push(`${ARCHES[arch].words} ${label}: ${pk ? `${pk.name} ${pk.version} (source ${pk.source} ${pk.sourceVersion})` : p}, ${f.licence ?? pk?.licence ?? "licence not stated"}`);
        }
      }
      return out;
    },
  };
}
