// The assembly: (an image's files and configuration, a kernel, optionally a boot loader and an init helper, options) -> a raw disk file, as a stream of bytes.
//
// The disk is a GPT with one EFI System Partition (FAT32 or FAT16, see fat.ts) holding
//     EFI/BOOT/BOOTX64.EFI (BOOTAA64.EFI)   the file firmware runs by default: the boot loader (method "loader") or the kernel itself (method "stub")
//     vmlinuz                                the kernel                                      (method "loader" only)
//     initrd.img                             the root file system: the image's files as a newc cpio archive, gzip compressed
//     loader/loader.conf, loader/entries/bootfile.conf   what the loader reads: the entry that names the kernel, the initramfs and the command line   (method "loader" only)
//
// SIZE IS KNOWN BEFORE THE FIRST BYTE: the partition table and the FATs at the start of the file say how big the initramfs is, and gzip's output size is only known by running it.
// So the archive is written twice: once into a counter (the measuring pass: the layers are read, the archive made and compressed, nothing kept), then for real while the file streams
// out. The price is the work done twice; the gain is that no byte of the file or of the image is ever held in memory beyond the buffers of the moment. `compression: "none"` needs no
// measuring pass (the size of a cpio archive is computed from the entries). A source that gives a different number of bytes the second time fails the stream in words.
import { Sha256 } from "./sha256.ts";
import type { ImageConfig } from "./config.ts";
import { ARCHES, archOfImage, checkEfiBinary, checkStaticElf } from "./arch.ts";
import type { BootArch } from "./arch.ts";
import { cpioChunks, planCpio } from "./cpio.ts";
import type { CpioEntry } from "./cpio.ts";
import { BootfileError, sizeWords } from "./errors.ts";
import { chooseVolumeSectors, fatDir, fatFile, planFat } from "./fat.ts";
import type { FatNode } from "./fat.ts";
import { MIB, SECTOR, FIRST_LBA, buildGpt, guidFromHash } from "./gpt.ts";
import { DEFAULT_NIC_MODULES, DEFAULT_STORAGE_MODULES, planModules } from "./modules.ts";
import type { ModulePlan, ModuleSource } from "./modules.ts";
import { HELPER_DIR, cmdlineWord, directCommand, joinCmdline, renderDhcpScript, renderInitScript, resolveProgram, runSpecOf } from "./init.ts";
import type { ExitAction, NetworkMode } from "./init.ts";
import { collectRootfs } from "./rootfs.ts";
import type { FileWalk } from "./rootfs.ts";
import { segmentStream, totalLength, bytes, zeros } from "./segments.ts";
import type { Segment } from "./segments.ts";

export type BootMethod = "loader" | "stub";
export type Compression = "gzip" | "none";

export interface BootfileImage {
  /** `architecture` of the image record ("amd64", "arm64"). Checked against the target. */
  architecture?: string | undefined;
  config: ImageConfig;
  /** The image's id and a name for the boot menu entry (both optional). */
  id?: string | undefined;
  name?: string | undefined;
  /** The image's files: a flat, ordered walk (see rootfs.ts). It is read once, when the disk is planned; the bytes of each file are read again for every writing of the disk. */
  files: FileWalk;
}

export interface BootfileOptions {
  /** Target machine. Default: the image's own architecture. */
  arch?: BootArch;
  /** How the firmware reaches the kernel; see the note. Default "loader" (needs `loader`). */
  method?: BootMethod;
  /** Run this instead of the image's Entrypoint and Cmd. */
  command?: string[];
  hostname?: string;
  /** "dhcp" (default): ask for an address on the first network interface. */
  network?: NetworkMode;
  /** What the init helper does when the command ends. Default "ask". */
  onExit?: ExitAction;
  askSeconds?: number;
  /** `console=` values, the last being the one /dev/console is. Default: a serial port then the screen. */
  consoles?: string[];
  /** Words added to the kernel command line. */
  extraCmdline?: string;
  /** Default "gzip" (CompressionStream; refused where there is none). */
  compression?: Compression;
  /** Let an image of another architecture than the target be written (its programs will not run; useful only for a test). */
  allowArchMismatch?: boolean;
  /** Seconds since 1970 for every time written (FAT, cpio files made here). Default 2024-01-01 00:00:00 UTC. */
  timestamp?: number;
  /** Kernel modules for the initramfs (needs `modules` in the input and the init helper). */
  modules?: ModuleOptions;
  /** A second partition for data that survives a restart (needs the init helper, and a kernel that can read the disk and mount ext2 or ext4: see modules). Absent: no data partition. */
  data?: DataOptions;
  /** Free space left in the partition after its contents. Default 8 MiB. */
  slackBytes?: number;
  /** The partition is never smaller than this. Default 16 MiB. */
  minEspBytes?: number;
  /** Refuse a disk file larger than this. Default `DEFAULT_MAX_DISK_BYTES`. */
  maxDiskBytes?: number;
  /** GUIDs (8-4-4-4-12). Default: derived from what the disk holds, so the same inputs give the same disk. */
  diskGuid?: string;
  partitionGuid?: string;
}

export interface DataOptions {
  /** Size of the data partition in bytes, rounded up to a whole MiB. Default 256 MiB (`DEFAULT_DATA_BYTES`), at least 16 MiB. The file is that much bigger. */
  bytes?: number;
  /** Paths inside the image to keep on the data partition, besides the image's own `Volumes`. */
  volumes?: string[];
  /** Also keep the image's declared `Volumes` (default true). */
  imageVolumes?: boolean;
  /** Default true: when the partition cannot be found or mounted the command is not started. False starts it anyway (what it writes to the volume paths then goes to memory and is lost). */
  required?: boolean;
  /** Seconds the init waits for the partition to appear. Default 20. */
  waitSeconds?: number;
}

export interface ModuleOptions {
  /** Modules to load at start whatever the hardware, by name (`virtio_net`, `ext4`). A name the kernel does not have is refused. */
  load?: string[];
  /** Modules to load when the hardware they serve is present. A name the kernel does not have is refused. */
  autoload?: string[];
  /** Also use the library's default sets: the common network cards (when the network is on). Default true. */
  defaults?: boolean;
}

export interface BootfileInput {
  image: BootfileImage;
  /** The Linux kernel, built with the EFI stub (an x86-64 bzImage, an arm64 Image). Bytes in; nothing is bundled or downloaded. */
  kernel: Uint8Array;
  /** The boot loader for `method: "loader"`: the systemd-boot EFI binary for the target. */
  loader?: Uint8Array;
  /** The kernel's module directory (`/lib/modules/<release>`), for a kernel whose drivers are modules. See modules.ts for what it must hold. */
  modules?: ModuleSource;
  /** The init helper: a static busybox for the target. Without it the image's program is the init process (see init.ts `directCommand`). */
  busybox?: Uint8Array;
  options?: BootfileOptions;
}

export interface BootfilePlan {
  arch: BootArch;
  method: BootMethod;
  init: "helper" | "direct";
  /** The kernel command line the loader entry carries (for method "stub": what the kernel's built-in command line must say). */
  cmdline: string;
  /** What is on the partition, in the order of the tree: path and size. */
  files: { path: string; size: number }[];
  esp: { fat: "FAT16" | "FAT32"; clusterBytes: number; bytes: number; freeBytes: number };
  initramfs: { compression: Compression; members: number; unpackedBytes: number; bytes: number };
  /** The kernel modules put in the initramfs, when a module directory was given. */
  modules?: { release: string; files: number; bytes: number; names: string[]; load: string[]; autoload: string[] };
  /** The data partition, when one was asked for. */
  data?: { bytes: number; firstLba: number; partitionGuid: string; volumes: string[]; required: boolean };
  diskBytes: number;
  diskGuid: string;
  partitionGuid: string;
  /** About how much memory the machine needs: the initramfs twice (as loaded and as unpacked) and room for the system. */
  ramHintBytes: number;
  /** Things left out or changed that the person should read. */
  notes: string[];
}

export interface BootDisk {
  /** The size of the disk file in bytes. */
  size: number;
  plan: BootfilePlan;
  /** A new stream of the file's bytes; call again for another copy (the layers are read again). */
  stream(): ReadableStream<Uint8Array>;
}

/** The disk file is refused above this: 8 GiB (the partition is FAT32 with 4 KiB clusters at most, and no file on it can be 4 GiB). */
export const DEFAULT_MAX_DISK_BYTES = 8 * 1024 * 1024 * 1024;
export const DEFAULT_DATA_BYTES = 256 * MIB;
export const MIN_DATA_BYTES = 16 * MIB;
/** Paths a volume may not be: they are the machine's own or the helper's. */
const RESERVED_VOLUMES = ["/proc", "/sys", "/dev", "/run", "/.bootfile", "/lib/modules"];
export const DEFAULT_TIMESTAMP = 1704067200; // 2024-01-01T00:00:00Z
const enc = new TextEncoder();

const KERNEL_NAME = "vmlinuz";
const INITRD_NAME = "initrd.img";

async function* readerChunks(s: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const r = s.getReader();
  try {
    for (;;) {
      const x = await r.read();
      if (x.done) return;
      yield x.value;
    }
  } finally {
    await r.cancel().catch(() => {});
  }
}

/** Gzip of a chunk source, through the platform's CompressionStream, pulled as the consumer reads. */
async function* gzipChunks(src: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const w = cs.writable.getWriter();
  const pump = (async () => {
    try {
      for await (const c of src) await w.write(c as Uint8Array<ArrayBuffer>);
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
    }
  })();
  try {
    yield* readerChunks(cs.readable);
  } finally {
    await w.abort("the reader stopped").catch(() => {});
    await pump;
  }
}

/** Whether `text` (ASCII) occurs in `b`. */
function includesText(b: Uint8Array, text: string): boolean {
  const t = enc.encode(text);
  outer: for (let i = 0; i + t.length <= b.length; i++) {
    for (let k = 0; k < t.length; k++) if (b[i + k] !== t[k]) continue outer;
    return true;
  }
  return false;
}

const sha = (...parts: Uint8Array[]): Uint8Array => {
  const h = new Sha256();
  for (const p of parts) h.update(p);
  return h.digest();
};

function validateOptions(o: BootfileOptions): void {
  if (o.hostname !== undefined && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/.test(o.hostname)) throw new BootfileError("bad_option", `the hostname ${JSON.stringify(o.hostname)} must be letters, digits, dots and hyphens, starting with a letter or digit, at most 63 characters.`);
  if (o.askSeconds !== undefined && (!Number.isInteger(o.askSeconds) || o.askSeconds < 1 || o.askSeconds > 3600)) throw new BootfileError("bad_option", "askSeconds must be a whole number of seconds from 1 to 3600.");
  for (const c of o.consoles ?? []) if (!/^[A-Za-z0-9]+(,[0-9A-Za-z]+)?$/.test(c)) throw new BootfileError("bad_option", `the console ${JSON.stringify(c)} must look like "ttyS0,115200" or "tty0".`);
  if (o.extraCmdline !== undefined && /[\u0000-\u001f\u007f]/.test(o.extraCmdline)) throw new BootfileError("bad_option", "extraCmdline must not contain a newline or another control character.");
  if (o.timestamp !== undefined && (!Number.isInteger(o.timestamp) || o.timestamp < 315532800 || o.timestamp > 4354819199)) throw new BootfileError("bad_option", "timestamp must be a whole number of seconds from 1980 to 2107.");
  const d = o.data;
  if (d) {
    if (d.bytes !== undefined && (!Number.isInteger(d.bytes) || d.bytes < MIN_DATA_BYTES || d.bytes > 2 ** 41)) throw new BootfileError("bad_option", `the data partition must be a whole number of bytes, at least ${MIN_DATA_BYTES / MIB} MiB (and the disk file must stay under maxDiskBytes).`);
    if (d.waitSeconds !== undefined && (!Number.isInteger(d.waitSeconds) || d.waitSeconds < 0 || d.waitSeconds > 600)) throw new BootfileError("bad_option", "data waitSeconds must be a whole number of seconds from 0 to 600.");
  }
  if (o.slackBytes !== undefined && (!Number.isInteger(o.slackBytes) || o.slackBytes < 0)) throw new BootfileError("bad_option", "slackBytes must be a whole number of bytes, 0 or more.");
}

/** A volume path as the init binds it: absolute, no empty, `.` or `..` part, no control character, not one of the machine's own directories. */
export function normalizeVolume(p: string): string {
  if (!p.startsWith("/")) throw new BootfileError("bad_volume", `the volume path ${JSON.stringify(p)} must be absolute (start with a slash).`);
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new BootfileError("bad_volume", `the volume path ${JSON.stringify(p)} contains a control character.`);
  const parts = p.split("/").slice(1);
  if (parts.at(-1) === "") parts.pop(); // one trailing slash is allowed
  if (parts.length === 0) throw new BootfileError("bad_volume", 'the volume path "/" is the whole root; name a directory.');
  if (parts.some((x) => x === "" || x === "." || x === "..")) throw new BootfileError("bad_volume", `the volume path ${JSON.stringify(p)} has an empty, "." or ".." part; write it in its plain form.`);
  const n = "/" + parts.join("/");
  for (const r of RESERVED_VOLUMES) if (n === r || n.startsWith(r + "/")) throw new BootfileError("bad_volume", `the volume path ${n} is inside ${r}, which the machine uses itself.`);
  return n;
}

/** Make the disk: validate everything, read the image once to plan it (and once more to measure a compressed archive), and return the file's size and a way to stream it. */
export async function createBootDisk(input: BootfileInput): Promise<BootDisk> {
  const o = input.options ?? {};
  validateOptions(o);
  const notes: string[] = [];
  const timestamp = o.timestamp ?? DEFAULT_TIMESTAMP;

  // --- the target ---
  const fromImage = archOfImage(input.image.architecture);
  const arch = o.arch ?? fromImage;
  if (!arch) {
    throw new BootfileError("arch_unknown", input.image.architecture ? `the image is for "${input.image.architecture}", which this version does not boot (x86-64 and arm64 only). Say the target with the arch option if you know it is right.` : "the image does not say its architecture and no arch option was given: say whether the disk is for x86_64 or aarch64.");
  }
  if (input.image.architecture !== undefined && fromImage !== arch && !o.allowArchMismatch) {
    throw new BootfileError("arch_mismatch", `the image is built for ${input.image.architecture} but the disk is for ${ARCHES[arch].words}: its programs would not run. Use an image for ${ARCHES[arch].oci}, or pick the other target.`);
  }

  // --- the method and the files supplied ---
  const method: BootMethod = o.method ?? "loader";
  if (method === "loader" && !input.loader) {
    throw new BootfileError("loader_missing", `no boot loader was supplied. Supply the systemd-boot EFI binary for the target as \`loader\` (the default method), or choose method "stub" to use the kernel itself as the boot file, which needs a kernel built with its command line inside (see the README).`);
  }
  checkEfiBinary(input.kernel, arch, "the kernel");
  if (method === "loader") checkEfiBinary(input.loader!, arch, "the boot loader");
  if (input.busybox) checkStaticElf(input.busybox, arch, "the init helper (busybox)");
  const init: "helper" | "direct" = input.busybox ? "helper" : "direct";

  // --- the image's files and what is added to them ---
  const tree = await collectRootfs(input.image.files);
  if (tree.entries.has(".bootfile")) throw new BootfileError("reserved_path", `the image has a /.bootfile, the directory this tool keeps for its init helper. Remove it from the image or rename it.`);
  const hostname = o.hostname ?? "bootfile";
  const spec = runSpecOf(input.image.config, {
    hostname,
    ...(o.command ? { command: o.command } : {}),
    passwd: await tree.readText("/etc/passwd"),
    group: await tree.readText("/etc/group"),
  });
  const dirEntry = (path: string, mode = 0o755): CpioEntry => ({ path, kind: "dir", mode, uid: 0, gid: 0, mtime: timestamp });
  const fileEntry = (path: string, data: Uint8Array, mode: number): CpioEntry => ({ path, kind: "file", mode, uid: 0, gid: 0, mtime: timestamp, data });
  // the console and /dev/null: the kernel opens /dev/console in the root before it starts init, and a program with no console has no standard input or output
  tree.addIfAbsent(dirEntry("dev"), timestamp);
  tree.addIfAbsent({ path: "dev/console", kind: "char", mode: 0o600, uid: 0, gid: 0, mtime: timestamp, major: 5, minor: 1 }, timestamp);
  tree.addIfAbsent({ path: "dev/null", kind: "char", mode: 0o666, uid: 0, gid: 0, mtime: timestamp, major: 1, minor: 3 }, timestamp);
  const has = (abs: string): boolean => tree.lookup(abs)?.kind === "file";
  // --- the data partition: which paths live on it ---
  const dataOpt = o.data;
  let dataVolumes: string[] = [];
  if (dataOpt) {
    if (!input.busybox) throw new BootfileError("data_needs_helper", "a data partition was asked for but there is no init helper (busybox) to find, format and mount it. Supply a static busybox.");
    if (!includesText(input.busybox, "mke2fs")) throw new BootfileError("data_needs_mke2fs", "the busybox supplied has no mke2fs applet, so the empty data partition could never be formatted on first boot. Use a busybox with it (Debian's busybox-static has it).");
    const paths = [...(dataOpt.imageVolumes === false ? [] : input.image.config.volumes ?? []), ...(dataOpt.volumes ?? [])].map(normalizeVolume);
    dataVolumes = [...new Set(paths)].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0));
    if (dataVolumes.length === 0) notes.push("A data partition was asked for but no path is kept on it: the image declares no volumes and none were named. The partition is mounted at /.bootfile/data and nothing else uses it.");
    if (!input.modules) notes.push("No module directory was supplied: the kernel must have the driver of the disk this machine boots from, and ext2 or ext4, built in for the data partition to be found and mounted.");
  }
  let modulePlan: ModulePlan | undefined;
  if (input.modules) {
    if (!input.busybox) throw new BootfileError("modules_need_helper", "kernel modules were supplied but there is no init helper (busybox) to load them. Supply a static busybox, or leave the modules out and use a kernel with the drivers built in.");
    const mo = o.modules ?? {};
    const defaults = mo.defaults !== false;
    modulePlan = await planModules(input.modules, {
      load: mo.load,
      autoload: mo.autoload,
      optionalAutoload: [...(defaults && (o.network ?? "dhcp") === "dhcp" ? DEFAULT_NIC_MODULES : []), ...(dataOpt && defaults ? DEFAULT_STORAGE_MODULES : [])],
      optionalLoad: dataOpt ? ["crc32c_generic", "ext2", "ext4"] : [],
    });
    notes.push(...modulePlan.notes);
  } else if (o.modules && ((o.modules.load?.length ?? 0) > 0 || (o.modules.autoload?.length ?? 0) > 0)) {
    throw new BootfileError("modules_missing_source", "modules to load were named but no module directory was supplied (the `modules` input).");
  }
  let rdinit: string;
  let direct: { words: string[] } | undefined;
  if (init === "helper") {
    resolveProgram(spec, has); // the program must exist in the image; refused now rather than at power on
    for (const d of ["proc", "sys", "run", "etc"]) tree.addIfAbsent(dirEntry(d), timestamp);
    tree.addIfAbsent(dirEntry("tmp", 0o1777), timestamp);
    tree.addIfAbsent(dirEntry(".bootfile"), timestamp);
    tree.addIfAbsent(fileEntry(".bootfile/busybox", input.busybox!, 0o755), timestamp);
    tree.addIfAbsent(
      fileEntry(".bootfile/init", enc.encode(renderInitScript(spec, { hostname, network: o.network ?? "dhcp", onExit: o.onExit ?? "ask", askSeconds: o.askSeconds ?? 30, modules: modulePlan?.script, data: dataOpt ? { volumes: dataVolumes, required: dataOpt.required !== false, waitSeconds: dataOpt.waitSeconds ?? 20 } : undefined })), 0o755),
      timestamp,
    );
    tree.addIfAbsent({ path: ".bootfile/sh", kind: "symlink", mode: 0o777, uid: 0, gid: 0, mtime: timestamp, target: "busybox" }, timestamp);
    tree.addIfAbsent(fileEntry(".bootfile/udhcpc.script", enc.encode(renderDhcpScript()), 0o755), timestamp);
    // method "stub": the kernel's built-in command line names /init, so /init leads to the helper unless the image has its own
    if (!tree.addIfAbsent({ path: "init", kind: "symlink", mode: 0o777, uid: 0, gid: 0, mtime: timestamp, target: ".bootfile/init" }, timestamp)) {
      notes.push("The image has its own /init; it is left alone. The kernel command line names /.bootfile/init (rdinit=), which is what starts the image's command. With method \"stub\" the kernel's built-in command line must say rdinit=/.bootfile/init itself.");
    }
    rdinit = `${HELPER_DIR}/init`;
    if (modulePlan) {
      const dirOf = (p: string): string => {
        const e = tree.lookup(p);
        if (e === undefined) return p.slice(1);
        if (e.kind !== "dir") throw new BootfileError("modules_no_dir", `the image's ${p} is not a directory (nor a link to one), so the kernel modules have nowhere to go.`);
        return e.path;
      };
      const libDir = dirOf("/lib");
      for (const e of modulePlan.entries(libDir, timestamp)) {
        if (!tree.addIfAbsent(e, timestamp)) throw new BootfileError("modules_conflict", `the image already has "${e.path}"; the kernel modules would overwrite it. Remove /lib/modules/${modulePlan.release} from the image.`);
      }
      // the kernel runs /sbin/modprobe when it wants a module itself (a crypto algorithm, a file system): busybox's modprobe reads the index files written above
      tree.addIfAbsent({ path: `${dirOf("/sbin")}/modprobe`, kind: "symlink", mode: 0o777, uid: 0, gid: 0, mtime: timestamp, target: `${HELPER_DIR}/busybox` }, timestamp);
    }
  } else {
    const d = directCommand(spec, has);
    rdinit = d.rdinit;
    direct = { words: d.words };
    notes.push(...d.notes);
    notes.push("No init helper was supplied: the image's program is the init process, started with nothing set up: /proc, /sys and /dev are not mounted, the loopback interface is down, there is no DHCP, the program runs as root in /, and when it exits the kernel stops with a panic. Supply a static busybox for the helper.");
  }

  const list = tree.sorted();
  const cplan = planCpio(list);

  // --- the command line ---
  const consoles = o.consoles ?? (arch === "x86_64" ? ["ttyS0,115200", "tty0"] : ["ttyAMA0,115200", "tty0"]);
  const words: string[] = [];
  if (method === "stub") words.push("initrd=\\" + INITRD_NAME);
  for (const c of consoles) words.push(`console=${c}`);
  if (o.extraCmdline) words.push(o.extraCmdline.trim());
  words.push(`rdinit=${cmdlineWord(rdinit, "the init path")}`);
  if (direct) words.push(...direct.words);
  const cmdline = joinCmdline(words);

  // --- the initramfs: measure it ---
  const compression: Compression = o.compression ?? "gzip";
  if (compression === "gzip" && typeof CompressionStream === "undefined") {
    throw new BootfileError("no_gzip", 'this environment has no CompressionStream, so the initramfs cannot be compressed here. Pass compression: "none" for an uncompressed archive (larger; the kernel reads it as it is).');
  }
  const rawChunks = (): AsyncIterable<Uint8Array> => cpioChunks(cplan);
  const initChunks = (): AsyncIterable<Uint8Array> => (compression === "gzip" ? gzipChunks(rawChunks()) : rawChunks());
  let initBytes = cplan.size;
  if (compression === "gzip") {
    initBytes = 0;
    for await (const c of initChunks()) initBytes += c.length;
  }

  // --- identities derived from content ---
  const treeHash = new Sha256();
  for (const e of list) {
    const size = e.kind === "file" ? (e.data === undefined ? 0 : e.data instanceof Uint8Array ? e.data.length : e.data.size) : 0;
    treeHash.update(enc.encode(`${e.path}\0${e.kind}\0${e.mode}\0${e.uid}\0${e.gid}\0${e.mtime}\0${size}\0${e.target ?? ""}\n`));
  }
  const seed = sha(
    enc.encode(JSON.stringify({ v: 1, arch, method, init, cmdline, compression, image: input.image.id ?? "", config: input.image.config, timestamp, initBytes, ...(dataOpt ? { data: [dataOpt.bytes ?? DEFAULT_DATA_BYTES, dataVolumes, dataOpt.required !== false] } : {}), modules: modulePlan ? [modulePlan.release, ...modulePlan.files.map((f) => `${f.path}:${f.size}`)] : [] })),
    treeHash.digest(),
    sha(input.kernel),
    input.loader ? sha(input.loader) : new Uint8Array(0),
    input.busybox ? sha(input.busybox) : new Uint8Array(0),
  );
  const derive = (label: string): Uint8Array => sha(seed, enc.encode(label));
  const diskGuid = o.diskGuid ?? guidFromHash(derive("disk"));
  const partitionGuid = o.partitionGuid ?? guidFromHash(derive("partition"));
  const vid = derive("volume");
  const volumeId = (vid[0]! | (vid[1]! << 8) | (vid[2]! << 16) | (vid[3]! << 24)) >>> 0;

  // --- the partition's files ---
  const efiName = ARCHES[arch].efiName;
  const title = (input.image.name ?? "container image").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 80);
  const initSource = { size: initBytes, open: initChunks, label: "the initramfs" };
  const bootChildren: [string, FatNode][] = [[efiName, fatFile(method === "loader" ? input.loader! : input.kernel)]];
  const rootChildren: [string, FatNode][] = [
    ["EFI", fatDir([["BOOT", fatDir(bootChildren)]])],
    [INITRD_NAME, fatFile(initSource)],
  ];
  if (method === "loader") {
    rootChildren.push([KERNEL_NAME, fatFile(input.kernel)]);
    const loaderConf = `default bootfile.conf\ntimeout 0\neditor no\n`;
    const entryConf = `title ${title} (bootfile)\nlinux /${KERNEL_NAME}\ninitrd /${INITRD_NAME}\noptions ${cmdline}\n`;
    rootChildren.push(["loader", fatDir([["loader.conf", fatFile(enc.encode(loaderConf))], ["entries", fatDir([["bootfile.conf", fatFile(enc.encode(entryConf))]])]])]);
  }
  const rootDir = fatDir(rootChildren);

  const fatOpts = { hiddenSectors: FIRST_LBA, volumeId, label: "BOOTFILE", timestamp };
  const slack = o.slackBytes ?? 8 * MIB;
  const minSectors = Math.ceil((o.minEspBytes ?? 16 * MIB) / SECTOR);
  const volSectors = chooseVolumeSectors(rootDir, fatOpts, slack, FIRST_LBA, minSectors);
  const fat = planFat(rootDir, { ...fatOpts, totalSectors: volSectors });
  const dataSectors = dataOpt ? Math.ceil((dataOpt.bytes ?? DEFAULT_DATA_BYTES) / MIB) * (MIB / SECTOR) : 0;
  const dataGuid = guidFromHash(derive("data"));
  const gpt = buildGpt({ partitionSectors: volSectors, diskGuid, partitionGuid, ...(dataOpt ? { data: { sectors: dataSectors, guid: dataGuid } } : {}) });
  const diskBytes = gpt.totalSectors * SECTOR;
  const maxDisk = o.maxDiskBytes ?? DEFAULT_MAX_DISK_BYTES;
  if (diskBytes > maxDisk) {
    throw new BootfileError("too_big", `the disk file would be ${sizeWords(diskBytes)}, over the limit of ${sizeWords(maxDisk)} (the boot partition would be ${sizeWords(volSectors * SECTOR)}: the image unpacks to ${sizeWords(cplan.size)}${dataOpt ? `; the data partition is ${sizeWords(dataSectors * SECTOR)}` : ""}). Use a smaller image, or raise maxDiskBytes if you mean it.`);
  }
  // the data partition is zeros: the init makes the file system on first boot (nothing here can run mkfs), and what zeros cost is only the size of the file
  const segments: Segment[] = [bytes(gpt.head), ...fat.segments, ...(dataOpt ? [zeros(dataSectors * SECTOR)] : []), bytes(gpt.tail)];
  if (totalLength(segments) !== diskBytes) throw new Error(`bootfile: the segments add up to ${totalLength(segments)} bytes but the disk is ${diskBytes}`);

  const plan: BootfilePlan = {
    arch,
    method,
    init,
    cmdline,
    files: fat.files.map((f) => ({ path: f.path, size: f.size })),
    esp: { fat: fat.type, clusterBytes: fat.clusterBytes, bytes: volSectors * SECTOR, freeBytes: (fat.clusters - fat.usedClusters) * fat.clusterBytes },
    initramfs: { compression, members: cplan.members, unpackedBytes: cplan.size, bytes: initBytes },
    ...(modulePlan ? { modules: { release: modulePlan.release, files: modulePlan.files.length, bytes: modulePlan.bytes, names: modulePlan.files.map((f) => f.name), load: modulePlan.script.load, autoload: modulePlan.script.autoload.map((a) => a.name) } } : {}),
    ...(dataOpt ? { data: { bytes: dataSectors * SECTOR, firstLba: gpt.dataFirstLba!, partitionGuid: dataGuid, volumes: dataVolumes, required: dataOpt.required !== false } } : {}),
    diskBytes,
    diskGuid,
    partitionGuid,
    ramHintBytes: initBytes + cplan.size + 256 * MIB,
    notes,
  };
  return { size: diskBytes, plan, stream: () => segmentStream(segments) };
}
