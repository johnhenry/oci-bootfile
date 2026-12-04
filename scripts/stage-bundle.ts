// Stage the files of one architecture's kernel bundle from the unpacked Debian packages (scripts/fetch-pins.sh), checking each as it is taken.
//
//   node scripts/stage-bundle.ts --arch x86_64 --root .cache/pins --out stage [--pins bundle/pins.json]
//
//   the kernel         boot/vmlinuz-<release> of the linux-image package: must be a PE/EFI-stub file for the architecture (not gzip, not an ELF vmlinux)
//   the boot loader    systemd-boot's EFI binary: must be a PE file for the architecture
//   busybox            must be a static ELF for the architecture and name the applets the init uses (mke2fs, insmod, udhcpc)
//   the modules        the module tree reduced to the network card set, the storage set and ext2/ext4 with what they depend on (the library's own lists), as plain .ko, with
//                      modules.dep and modules.alias written by this repository's TypeScript depmod (src/depmod.ts, through src/modules.ts) and the package's modules.builtin
//   the licences       each package's copyright file, and SOURCES.txt (which Debian source package, which version, where)
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { checkEfiBinary, checkStaticElf } from "../src/arch.ts";
import type { BootArch } from "../src/arch.ts";
import { DEFAULT_NIC_MODULES, DEFAULT_STORAGE_MODULES, planModules } from "../src/modules.ts";
import { readModuleDir } from "../src/node/modules.ts";

/** The file systems the data partition needs, with the checksum module ext4 asks for by alias rather than by symbol. */
const BUNDLE_FILESYSTEM_MODULES = ["crc32c_generic", "ext2", "ext4"];
/** Every module the bundle's tree is reduced to (with what they depend on). The library's own lists are the source: nothing is repeated here. */
const BUNDLE_MODULES = [...DEFAULT_NIC_MODULES, ...DEFAULT_STORAGE_MODULES, ...BUNDLE_FILESYSTEM_MODULES];
/** What the init needs of busybox. */
const BUSYBOX_APPLETS = ["mke2fs", "insmod", "udhcpc"];

const EFI = { x86_64: "systemd-bootx64.efi", aarch64: "systemd-bootaa64.efi" } as const;
const DEB = { x86_64: "amd64", aarch64: "arm64" } as const;
const KEYWORD = { linux: /GPL-2/, systemd: /LGPL-2\.1/, busybox: /GPL-2/ } as Record<string, RegExp>;

interface Pin { name: string; version: string; source: string; sourceVersion: string; licence: string; path: string; sha256: string }

function fail(msg: string): never {
  process.stderr.write(`stage-bundle: ${msg}\n`);
  process.exit(1);
}

const write = (file: string, data: Uint8Array | string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
};

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { arch: { type: "string" }, root: { type: "string" }, out: { type: "string" }, pins: { type: "string", default: "bundle/pins.json" } } });
  const arch = values.arch as BootArch;
  if (arch !== "x86_64" && arch !== "aarch64") return fail("--arch must be x86_64 or aarch64");
  if (!values.root || !values.out) return fail("--root (the unpacked packages) and --out (the stage directory) are required");
  const pins = JSON.parse(readFileSync(values.pins!, "utf8")) as { snapshot: string; packages: Record<string, Pin[]> };
  const debs = pins.packages[DEB[arch]] ?? [];
  const find = (prefix: string): Pin => debs.find((p) => p.name.startsWith(prefix)) ?? fail(`pins.json has no ${prefix}* package for ${DEB[arch]}`);
  const kernelPkg = find("linux-image-"), loaderPkg = find("systemd-boot-efi"), busyPkg = find("busybox-static");
  const dir = (p: Pin): string => join(values.root!, p.name);
  for (const p of [kernelPkg, loaderPkg, busyPkg]) if (!existsSync(dir(p))) fail(`${dir(p)} does not exist: run scripts/fetch-pins.sh first`);
  const out = values.out;
  const summary: string[] = [`### Bundle parts for ${arch}`];
  const bytes = (f: string): Uint8Array => new Uint8Array(readFileSync(f));

  // the module directory and the kernel
  const modRoot = join(dir(kernelPkg), "usr/lib/modules");
  const releases = readdirSync(modRoot);
  if (releases.length !== 1) fail(`${modRoot} holds ${JSON.stringify(releases)}, not exactly one kernel release`);
  const release = releases[0]!;
  const kernelFile = join(dir(kernelPkg), `boot/vmlinuz-${release}`);
  const kernel = bytes(kernelFile);
  checkEfiBinary(kernel, arch, `the kernel ${kernelFile}`);
  write(join(out, arch, "vmlinuz"), kernel);
  summary.push(`- kernel ${kernelPkg.name} ${kernelPkg.version}: ${kernel.length} bytes, a PE/EFI file for ${arch}, release ${release}`);

  const loaderFile = join(dir(loaderPkg), "usr/lib/systemd/boot/efi", EFI[arch]);
  const loader = bytes(loaderFile);
  checkEfiBinary(loader, arch, `the boot loader ${loaderFile}`);
  write(join(out, arch, "systemd-boot.efi"), loader);
  summary.push(`- boot loader ${loaderPkg.name} ${loaderPkg.version}: ${loader.length} bytes, a PE file for ${arch}`);

  const busyFile = join(dir(busyPkg), "usr/bin/busybox");
  const busybox = bytes(busyFile);
  checkStaticElf(busybox, arch, `busybox ${busyFile}`);
  const text = Buffer.from(busybox);
  for (const applet of BUSYBOX_APPLETS) if (!text.includes(applet)) fail(`busybox ${busyFile} does not name the applet ${applet}`);
  write(join(out, arch, "busybox"), busybox);
  summary.push(`- init helper ${busyPkg.name} ${busyPkg.version}: ${busybox.length} bytes, a static ELF for ${arch} that names ${BUSYBOX_APPLETS.join(", ")}`);

  // the reduced module tree
  const src = await readModuleDir(join(modRoot, release), release);
  const plan = await planModules(src, { optionalLoad: BUNDLE_MODULES });
  const prefix = `lib/modules/${release}/`;
  let n = 0;
  for (const e of plan.entries("lib", 0)) {
    if (e.kind !== "file") continue;
    if (!e.path.startsWith(prefix)) fail(`unexpected module path ${e.path}`);
    if (!(e.data instanceof Uint8Array)) fail(`the module file ${e.path} is not held as bytes`);
    write(join(out, arch, "modules", release, e.path.slice(prefix.length)), e.data);
    n++;
  }
  const have = new Set(plan.files.map((f) => f.name));
  const left = BUNDLE_MODULES.filter((m) => !have.has(m));
  summary.push(`- modules: ${plan.files.length} of the kernel's ${src.files?.length ?? "?"} files kept (${plan.bytes} bytes unpacked), ${n} files written with modules.dep and modules.alias from the TypeScript depmod`);
  summary.push(`  - asked for and not present as a module (built in, or not in this kernel): ${left.length ? left.join(", ") : "none"}`);
  for (const note of plan.notes.slice(0, 60)) process.stdout.write(`note: ${note}\n`);
  for (const must of ["virtio_net", "virtio_blk", "ext4"]) if (!have.has(must)) fail(`the reduced tree has no ${must}: ${plan.notes.filter((x) => x.includes(must)).join(" ")}`);

  // the licences
  for (const p of [kernelPkg, loaderPkg, busyPkg]) {
    const docs = join(dir(p), "usr/share/doc");
    const copyright = [join(docs, p.name, "copyright"), ...(existsSync(docs) ? readdirSync(docs).map((d) => join(docs, d, "copyright")) : [])].find((f) => existsSync(f));
    if (!copyright) return fail(`${p.name} has no copyright file under ${docs}`);
    const t = readFileSync(copyright, "utf8");
    const kw = KEYWORD[p.source];
    if (kw && !kw.test(t)) fail(`the copyright file of ${p.name} does not mention ${kw}, but pins.json says its licence is ${p.licence}`);
    mkdirSync(join(out, "licences"), { recursive: true });
    copyFileSync(copyright, join(out, "licences", `${p.name}.copyright`));
  }
  const lines = [
    "Sources of the files in this bundle.",
    "Each file comes from a Debian package, unpacked unchanged (the module tree is reduced to the modules listed in the manifest, decompressed, with new modules.dep and modules.alias).",
    "The corresponding source is the Debian source package of the same version; its files are in the pool directory named below at the snapshot named below.",
    "",
    `snapshot: https://snapshot.debian.org/archive/debian/${pins.snapshot}/`,
    "",
    ...debs.flatMap((p) => [
      `package ${p.name} ${p.version} (${DEB[arch]}), sha256 ${p.sha256}`,
      `  source package ${p.source} ${p.sourceVersion}, licence ${p.licence} (the package's copyright file is licences/${p.name}.copyright)`,
      `  https://snapshot.debian.org/archive/debian/${pins.snapshot}/${dirname(p.path)}/`,
    ]),
    "",
  ];
  write(join(out, "licences", "SOURCES.txt"), lines.join("\n"));
  summary.push(`- licences: ${debs.length} copyright files and SOURCES.txt`);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n") + "\n", { flag: "a" });
  process.stdout.write(summary.join("\n") + "\n");
}

main().catch((e: unknown) => {
  process.stderr.write(`stage-bundle: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
