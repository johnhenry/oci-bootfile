import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "./helpers/expect.ts";
import type { ImageConfig } from "../src/config.ts";
import { createBootDisk } from "../src/bootfile.ts";
import type { BootDisk, BootfileInput, BootfileOptions } from "../src/bootfile.ts";
import { BootfileError } from "../src/errors.ts";
import type { FileEntry } from "../src/rootfs.ts";
import { collect, fakeElf, fakePe, imageFs, layer, pattern, sha256, tempDir } from "./helpers/fixtures.ts";
import { readCpioRef, readFatRef, readGptRef } from "./helpers/readers.ts";

const MIB = 1024 * 1024;
const X64 = 0x8664;
const A64 = 0xaa64;

const nginxLayer = layer([
  { path: "etc/", type: "dir" },
  { path: "etc/passwd", type: "file", data: "root:x:0:0:root:/root:/bin/sh\nnginx:x:101:101:nginx:/var/cache/nginx:/sbin/nologin\n" },
  { path: "etc/group", type: "file", data: "root:x:0:\nnginx:x:101:\n" },
  { path: "usr/", type: "dir" },
  { path: "usr/sbin/", type: "dir" },
  { path: "usr/sbin/nginx", type: "file", data: pattern(300_000, 21), mode: 0o755 },
  { path: "docker-entrypoint.sh", type: "file", data: "#!/bin/sh\nexec \"$@\"\n", mode: 0o755 },
  { path: "usr/share/nginx/html/index.html", type: "file", data: "<h1>hello</h1>\n" },
]);
const NGINX: ImageConfig = { entrypoint: ["/docker-entrypoint.sh"], cmd: ["/usr/sbin/nginx", "-g", "daemon off;"], env: ["NGINX_VERSION=1.27.3"], workingDir: "" };

async function input(extra: Partial<BootfileInput> = {}, config: ImageConfig = NGINX, layers = [nginxLayer], arch = "amd64"): Promise<{ input: BootfileInput; close(): Promise<void> }> {
  const { files, close } = await imageFs(layers);
  return {
    close,
    input: { image: { architecture: arch, config, id: "sha256:" + "ab".repeat(32), name: "nginx:latest", files }, kernel: fakePe(X64, 40_000, 1), loader: fakePe(X64, 20_000, 2), busybox: fakeElf(62, [1], 3000, 4), ...extra },
  };
}

async function make(extra: Partial<BootfileInput> = {}, options: BootfileOptions = {}, config?: ImageConfig): Promise<{ disk: BootDisk; bytes: Uint8Array }> {
  const { input: i, close } = await input({ options: { compression: "none", ...options }, ...extra }, config);
  const disk = await createBootDisk(i);
  const bytes = await collect(disk.stream());
  await close();
  return { disk, bytes };
}

/** Parse the whole disk with the independent readers and give back what is on the partition. */
function open(bytes: Uint8Array): { gpt: ReturnType<typeof readGptRef>; part: Uint8Array; fat: ReturnType<typeof readFatRef> } {
  const gpt = readGptRef(bytes);
  const e = gpt.entries[0]!;
  const part = bytes.subarray(e.first * 512, (e.last + 1) * 512);
  return { gpt, part, fat: readFatRef(part) };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { return e instanceof BootfileError ? `${e.code}: ${e.message}` : `OTHER: ${String(e)}`; }
  return "ok";
};

describe("the whole disk: x86-64, boot loader, init helper", () => {
  it("is a GPT with one ESP holding BOOTX64.EFI, the kernel, an initramfs and the loader's entry; every part reads back", async () => {
    const { disk, bytes } = await make();
    expect(bytes.length).toBe(disk.size);
    expect(disk.size).toBe(disk.plan.diskBytes);
    const { gpt, part, fat } = open(bytes);
    expect(gpt.entries).toHaveLength(1);
    expect(gpt.entries[0]!.type).toBe("c12a7328-f81f-11d2-ba4b-00a0c93ec93b");
    expect(gpt.diskGuid).toBe(disk.plan.diskGuid);
    expect(gpt.entries[0]!.unique).toBe(disk.plan.partitionGuid);
    expect(gpt.entries[0]!.first).toBe(2048);
    expect(part.length).toBe(disk.plan.esp.bytes);
    expect(part.length % MIB).toBe(0);
    expect(fat.type).toBe(disk.plan.esp.fat);
    expect([...fat.files.keys()].sort()).toEqual(["EFI/BOOT/BOOTX64.EFI", "initrd.img", "loader/entries/bootfile.conf", "loader/loader.conf", "vmlinuz"]);
    expect(Buffer.compare(fat.files.get("EFI/BOOT/BOOTX64.EFI")!.data, fakePe(X64, 20_000, 2))).toBe(0); // the loader
    expect(Buffer.compare(fat.files.get("vmlinuz")!.data, fakePe(X64, 40_000, 1))).toBe(0); // the kernel
    const conf = new TextDecoder().decode(fat.files.get("loader/loader.conf")!.data);
    expect(conf).toBe("default bootfile.conf\ntimeout 0\neditor no\n");
    const entry = new TextDecoder().decode(fat.files.get("loader/entries/bootfile.conf")!.data);
    expect(entry).toBe(`title nginx:latest (bootfile)\nlinux /vmlinuz\ninitrd /initrd.img\noptions ${disk.plan.cmdline}\n`);
    expect(disk.plan.cmdline).toBe("console=ttyS0,115200 console=tty0 rdinit=/.bootfile/init");
    expect(disk.plan.method).toBe("loader");
    expect(disk.plan.init).toBe("helper");
    expect(fat.freeClusters * fat.spc * 512).toBeGreaterThanOrEqual(8 * MIB); // the slack
    expect(fat.volumeId).toBeGreaterThan(0);
  });

  it("the initramfs holds the image and the helper: the script, busybox, /init, the console node, the mount points, and none of the image's own paths is changed", async () => {
    const { disk, bytes } = await make();
    const { fat } = open(bytes);
    const initrd = fat.files.get("initrd.img")!.data;
    expect(initrd.length).toBe(disk.plan.initramfs.bytes);
    const m = readCpioRef(initrd);
    const by = Object.fromEntries(m.map((x) => [x.name, x]));
    expect(m.map((x) => x.name)).toEqual(m.map((x) => x.name).sort()); // parents first
    expect(Buffer.compare(by[".bootfile/busybox"]!.data, fakeElf(62, [1], 3000, 4))).toBe(0);
    expect(by[".bootfile/busybox"]!.mode).toBe(0o100755);
    const script = new TextDecoder().decode(by[".bootfile/init"]!.data);
    expect(script.startsWith("#!/.bootfile/busybox sh\n")).toBe(true);
    expect(script).toContain("'/docker-entrypoint.sh' '/usr/sbin/nginx' '-g' 'daemon off;'");
    expect(script).toContain("'NGINX_VERSION=1.27.3'");
    expect(by[".bootfile/init"]!.mode).toBe(0o100755);
    expect(by[".bootfile/udhcpc.script"]).toBeDefined();
    expect([by["init"]!.mode, new TextDecoder().decode(by["init"]!.data)]).toEqual([0o120777, ".bootfile/init"]);
    expect([by["dev/console"]!.mode, by["dev/console"]!.rmajor, by["dev/console"]!.rminor]).toEqual([0o020600, 5, 1]);
    expect([by["dev/null"]!.rmajor, by["dev/null"]!.rminor]).toEqual([1, 3]);
    expect(by["tmp"]!.mode).toBe(0o041777);
    for (const d of ["proc", "sys", "run", "etc"]) expect(by[d]!.mode & 0o170000).toBe(0o040000);
    expect(Buffer.compare(by["usr/sbin/nginx"]!.data, pattern(300_000, 21))).toBe(0);
    expect(new TextDecoder().decode(by["usr/share/nginx/html/index.html"]!.data)).toBe("<h1>hello</h1>\n");
    expect(disk.plan.initramfs.unpackedBytes).toBe(initrd.length); // compression none: the archive is the file
    expect(disk.plan.initramfs.members).toBe(m.length);
  });

  it("gzip: the initramfs is a gzip stream that unzips to the same archive, and the size measured beforehand is exactly the size written", async () => {
    const { disk, bytes } = await make({}, { compression: "gzip" });
    const { fat } = open(bytes);
    const gz = fat.files.get("initrd.img")!.data;
    expect(gz.length).toBe(disk.plan.initramfs.bytes);
    expect(gz[0]).toBe(0x1f);
    expect(gz[1]).toBe(0x8b);
    const raw = gunzipSync(gz);
    expect(raw.length).toBe(disk.plan.initramfs.unpackedBytes);
    expect(readCpioRef(raw).some((m) => m.name === ".bootfile/init")).toBe(true);
    expect(gz.length).toBeLessThan(raw.length); // the patterned file is not random, so it does compress
    const none = await make({}, { compression: "none" });
    expect(Buffer.compare(raw, open(none.bytes).fat.files.get("initrd.img")!.data)).toBe(0);
  });

  it("is deterministic: the same inputs give the same bytes, from one disk twice and from two builds; any change to an input changes the disk and its GUIDs", async () => {
    const a = await make();
    const b = await make();
    expect(sha256(a.bytes)).toBe(sha256(b.bytes));
    expect(a.disk.plan.diskGuid).toBe(b.disk.plan.diskGuid);
    // one disk, two streams
    const { input: i, close } = await input({ options: { compression: "gzip" } });
    const d = await createBootDisk(i);
    expect(sha256(await collect(d.stream()))).toBe(sha256(await collect(d.stream())));
    await close();
    // a kernel that differs by one byte
    const k = fakePe(X64, 40_000, 1);
    k[5000]! ^= 1;
    const c = await make({ kernel: k });
    expect(sha256(c.bytes)).not.toBe(sha256(a.bytes));
    expect(c.disk.plan.diskGuid).not.toBe(a.disk.plan.diskGuid);
    expect(c.disk.plan.partitionGuid).not.toBe(a.disk.plan.partitionGuid);
    // supplied GUIDs are used as given
    const g = await make({}, { diskGuid: "11111111-2222-3333-4444-555555555555", partitionGuid: "66666666-7777-8888-9999-aaaaaaaaaaaa" });
    expect(open(g.bytes).gpt.diskGuid).toBe("11111111-2222-3333-4444-555555555555");
    expect(open(g.bytes).gpt.entries[0]!.unique).toBe("66666666-7777-8888-9999-aaaaaaaaaaaa");
    // a pinned digest of the whole disk (uncompressed initramfs): a change to any byte of the layout shows here and has to be looked at
    expect(sha256(a.bytes)).toBe(PINNED_DISK);
  });

  it("sizes: the partition is a whole number of MiB, never under the minimum, holds the contents plus the slack; a larger minimum makes it FAT32, the default is FAT16", async () => {
    const small = await make();
    expect(small.disk.plan.esp.fat).toBe("FAT16");
    expect(small.disk.plan.esp.bytes).toBe(16 * MIB);
    expect(small.disk.plan.esp.freeBytes).toBeGreaterThanOrEqual(8 * MIB);
    expect(small.disk.size).toBe(16 * MIB + 2 * MIB);
    const big = await make({}, { minEspBytes: 40 * MIB, slackBytes: 0 });
    expect(big.disk.plan.esp.fat).toBe("FAT32");
    expect(big.disk.plan.esp.bytes).toBe(40 * MIB);
    expect(open(big.bytes).fat.type).toBe("FAT32");
    // contents that need more than the minimum make it grow, by whole MiB, with the slack kept
    const grown = await make({ kernel: fakePe(X64, 30 * MIB, 1) }, { slackBytes: 5 * MIB });
    expect(grown.disk.plan.esp.bytes % MIB).toBe(0);
    expect(grown.disk.plan.esp.bytes).toBeGreaterThan(30 * MIB);
    expect(grown.disk.plan.esp.freeBytes).toBeGreaterThanOrEqual(5 * MIB);
    expect(grown.disk.plan.esp.bytes - 1 * MIB).toBeLessThan(30 * MIB + 5 * MIB + grown.disk.plan.initramfs.bytes + 2 * MIB);
    expect(open(grown.bytes).fat.files.get("vmlinuz")!.data.length).toBe(30 * MIB);
  });

  it("the stream comes in pieces of bounded size and an early cancel stops reading the image: a 150 MiB file is never held, nor read ahead of the consumer", async () => {
    let read = 0;
    const SIZE = 150 * MIB;
    const files: FileEntry[] = [{
      path: "big", kind: "file", mode: 0o755, uid: 0, gid: 0, mtime: 0,
      data: { size: SIZE, chunks: async function* () { for (let off = 0; off < SIZE; off += MIB) { const n = Math.min(MIB, SIZE - off); read += n; yield pattern(n, off); } } },
    }];
    const disk = await createBootDisk({
      image: { architecture: "amd64", config: { cmd: ["/big"] }, files },
      kernel: fakePe(X64, 1000), loader: fakePe(X64, 1000), options: { compression: "none" },
    });
    expect(disk.size).toBeGreaterThan(SIZE);
    expect(read).toBe(0); // planning read no data
    const r = disk.stream().getReader();
    let got = 0;
    let maxChunk = 0;
    while (got < 20 * MIB) {
      const x = await r.read();
      if (x.done) break;
      got += x.value.length;
      maxChunk = Math.max(maxChunk, x.value.length);
    }
    await r.cancel();
    expect(maxChunk).toBeLessThanOrEqual(2 * MIB);
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(40 * MIB); // about what the consumer took, not 150 MiB
  });
});

const PINNED_DISK = "9c603b98c6c6d29a8c10d1df97948550246d92b5256add3b6820a640bc2faea3";

describe("other targets and methods", () => {
  it("arm64: BOOTAA64.EFI, arm64 consoles, the same layout", async () => {
    const { input: i, close } = await input({ kernel: fakePe(A64, 30_000), loader: fakePe(A64, 10_000), busybox: fakeElf(183) }, NGINX, [nginxLayer], "arm64");
    const disk = await createBootDisk({ ...i, options: { compression: "none" } });
    const bytes = await collect(disk.stream());
    await close();
    const { fat } = open(bytes);
    expect([...fat.files.keys()]).toContain("EFI/BOOT/BOOTAA64.EFI");
    expect([...fat.files.keys()]).not.toContain("EFI/BOOT/BOOTX64.EFI");
    expect(disk.plan.arch).toBe("aarch64");
    expect(disk.plan.cmdline).toBe("console=ttyAMA0,115200 console=tty0 rdinit=/.bootfile/init");
  });

  it('method "stub": the kernel itself is BOOTX64.EFI, there is no loader and no entry, and the command line it must carry is reported with initrd=', async () => {
    const { disk, bytes } = await make({ loader: undefined }, { method: "stub" });
    const { fat } = open(bytes);
    expect([...fat.files.keys()].sort()).toEqual(["EFI/BOOT/BOOTX64.EFI", "initrd.img"]);
    expect(Buffer.compare(fat.files.get("EFI/BOOT/BOOTX64.EFI")!.data, fakePe(X64, 40_000, 1))).toBe(0);
    expect(disk.plan.cmdline).toBe("initrd=\\initrd.img console=ttyS0,115200 console=tty0 rdinit=/.bootfile/init");
  });

  it("an image with its own /init keeps it; the loader's command line names /.bootfile/init anyway, and a note says what a built-in command line must say", async () => {
    const l = layer([{ path: "init", type: "file", data: "#!/bin/s6\n", mode: 0o755 }, { path: "bin/", type: "dir" }, { path: "bin/app", type: "file", data: "a", mode: 0o755 }]);
    const { input: i, close } = await input({ options: { compression: "none" } }, { cmd: ["/bin/app"] }, [l]);
    const disk = await createBootDisk(i);
    const m = readCpioRef(open(await collect(disk.stream())).fat.files.get("initrd.img")!.data);
    await close();
    expect(new TextDecoder().decode(m.find((x) => x.name === "init")!.data)).toBe("#!/bin/s6\n");
    expect(disk.plan.cmdline).toContain("rdinit=/.bootfile/init");
    expect(disk.plan.notes.join(" ")).toMatch(/own \/init; it is left alone/);
  });

  it("the console list, extra words, hostname and the exit action are options; the entry's title cannot carry a newline", async () => {
    const { input: i, close } = await input({ options: { compression: "none", consoles: ["tty1"], extraCmdline: "quiet loglevel=3", hostname: "box-1", onExit: "poweroff", network: "none" } });
    i.image.name = "evil\nlinux /other";
    const disk = await createBootDisk(i);
    const { fat } = open(await collect(disk.stream()));
    await close();
    expect(disk.plan.cmdline).toBe("console=tty1 quiet loglevel=3 rdinit=/.bootfile/init");
    const entry = new TextDecoder().decode(fat.files.get("loader/entries/bootfile.conf")!.data);
    expect(entry.split("\n").filter((l) => l.startsWith("linux "))).toEqual(["linux /vmlinuz"]);
    const script = new TextDecoder().decode(readCpioRef(fat.files.get("initrd.img")!.data).find((m) => m.name === ".bootfile/init")!.data);
    expect(script).toContain("hostname 'box-1'");
    expect(script).not.toContain("udhcpc");
    expect(script).not.toContain("read -t");
  });
});

describe("no init helper supplied", () => {
  it("the image's program is the init process: rdinit, its variables and arguments on the command line, no /.bootfile in the archive, and a note that says what is not set up", async () => {
    const config: ImageConfig = { entrypoint: ["/usr/sbin/nginx"], cmd: ["-g", "daemon off;"], env: ["NGINX_VERSION=1.27.3"] };
    const { input: i, close } = await input({ busybox: undefined, options: { compression: "none" } }, config);
    const disk = await createBootDisk(i);
    const { fat } = open(await collect(disk.stream()));
    await close();
    expect(disk.plan.init).toBe("direct");
    expect(disk.plan.cmdline).toBe('console=ttyS0,115200 console=tty0 rdinit=/usr/sbin/nginx NGINX_VERSION=1.27.3 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin -- -g "daemon off;"');
    const names = readCpioRef(fat.files.get("initrd.img")!.data).map((m) => m.name);
    expect(names.some((n) => n.startsWith(".bootfile"))).toBe(false);
    expect(names).toContain("dev/console"); // the kernel opens it before init starts
    expect(names).not.toContain("init");
    expect(disk.plan.notes.join(" ")).toMatch(/No init helper was supplied.*\/proc, \/sys and \/dev are not mounted.*loopback.*no DHCP.*runs as root/s);
  });

  it("refuses what cannot work without it, in words that name the helper: a relative program that is not in the image, a user, a working directory, a value the kernel cannot carry", async () => {
    const t = async (config: ImageConfig): Promise<string> => {
      const { input: i, close } = await input({ busybox: undefined, options: { compression: "none" } }, config);
      try { return await code(createBootDisk(i)); } finally { await close(); }
    };
    expect(await t({ cmd: ["nothere"] })).toMatch(/^program_missing: .*"nothere" and no directory of its PATH/);
    expect(await t({ cmd: ["nginx"] })).toBe("ok"); // found as /usr/sbin/nginx along PATH at build time
    expect(await t({ cmd: ["/usr/sbin/nginx"], user: "nginx" })).toMatch(/^direct_user: .*runs as 101:101.*busybox/);
    expect(await t({ cmd: ["/usr/sbin/nginx"], workingDir: "/srv" })).toMatch(/^direct_workdir: /);
    expect(await t({ cmd: ["/usr/sbin/nginx", "a\"b"] })).toMatch(/^cmdline_unquotable: /);
    expect(await t({ cmd: ["/usr/sbin/nginx"], env: ["BIG=" + "x".repeat(2100)] })).toMatch(/^cmdline_too_long: .*buffer holds 2047.*helper/);
    // and with the helper the same images are accepted
    const { input: i, close } = await input({ options: { compression: "none" } }, { cmd: ["/usr/sbin/nginx", "a\"b"], user: "nginx", workingDir: "/srv", env: ["BIG=" + "x".repeat(2100)] });
    expect(await code(createBootDisk(i))).toBe("ok");
    await close();
  });
});

describe("refusals, in words, before anything is written", () => {
  const t = async (extra: Partial<BootfileInput>, options: BootfileOptions = {}, config?: ImageConfig, arch?: string): Promise<string> => {
    const { input: i, close } = await input({ ...extra, options: { compression: "none", ...options } }, config, [nginxLayer], arch);
    try { return await code(createBootDisk(i)); } finally { await close(); }
  };

  it("the files supplied must be what they are said to be: PE files for the target, a static ELF for the helper", async () => {
    expect(await t({ loader: undefined })).toMatch(/^loader_missing: no boot loader was supplied.*systemd-boot.*method "stub"/);
    expect(await t({ kernel: fakePe(A64) })).toMatch(/^arch_mismatch: the kernel is built for machine type 0xaa64 but the target is x86-64 \(0x8664\)/);
    expect(await t({ loader: fakePe(A64) })).toMatch(/^arch_mismatch: the boot loader/);
    expect(await t({ kernel: Uint8Array.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0]) })).toMatch(/^kernel_compressed: .*gzip data.*bzImage/);
    expect(await t({ kernel: fakeElf(62) })).toMatch(/^kernel_not_efi: .*ELF.*CONFIG_EFI_STUB/);
    expect(await t({ kernel: pattern(5000) })).toMatch(/^kernel_not_efi: .*"MZ"/);
    const noPe = fakePe(X64);
    noPe[0x80] = 0;
    expect(await t({ kernel: noPe })).toMatch(/^kernel_not_efi: .*no PE header/);
    expect(await t({ busybox: fakeElf(183) })).toMatch(/^arch_mismatch: the init helper \(busybox\) is built for ELF machine 183/);
    expect(await t({ busybox: fakeElf(62, [1, 3]) })).toMatch(/^helper_not_static: .*dynamically linked.*busybox-static/);
    expect(await t({ busybox: pattern(3000) })).toMatch(/^helper_not_elf/);
  });

  it("the image must match the target and have something to run", async () => {
    // with no arch option the target is the image's own, so it is the kernel that is then the wrong one
    expect(await t({}, {}, undefined, "arm64")).toMatch(/^arch_mismatch: the kernel is built for machine type 0x8664 but the target is arm64/);
    expect(await t({}, { arch: "x86_64" }, undefined, "arm64")).toMatch(/^arch_mismatch: the image is built for arm64 but the disk is for x86-64.*Use an image for amd64/);
    expect(await t({}, {}, undefined, "riscv64")).toMatch(/^arch_unknown: .*"riscv64".*x86-64 and arm64 only/);
    expect(await t({}, { arch: "x86_64", allowArchMismatch: true }, undefined, "arm64")).toBe("ok");
    expect(await t({}, {}, {})).toMatch(/^no_command: .*nothing to run at power on/);
    expect(await t({}, {}, { cmd: ["/missing"] })).toMatch(/^program_missing: .*\/missing/);
    expect(await t({}, {}, { cmd: ["/usr/sbin/nginx"], user: "ghost" })).toMatch(/^user_not_found: .*"ghost"/);
    expect(await t({}, { command: ["/usr/sbin/nginx"] }, {})).toBe("ok"); // the caller's command replaces the image's
  });

  it("the image must not use the helper's directory, and a disk over the limit is refused with the figures", async () => {
    const l = layer([{ path: ".bootfile/", type: "dir" }, { path: "bin/", type: "dir" }, { path: "bin/a", type: "file", data: "x" }]);
    const { input: i, close } = await input({ options: { compression: "none" } }, { cmd: ["/bin/a"] }, [l]);
    expect(await code(createBootDisk(i))).toMatch(/^reserved_path: the image has a \/\.bootfile/);
    await close();
    const r = await t({}, { maxDiskBytes: 10 * MIB });
    expect(r).toMatch(/^too_big: the disk file would be 18\.0 MiB \(18874368 bytes\), over the limit of 10\.0 MiB.*the image unpacks to/);
    // the stated default limit is 8 GiB
    const { DEFAULT_MAX_DISK_BYTES } = await import("../src/bootfile.ts");
    expect(DEFAULT_MAX_DISK_BYTES).toBe(8 * 1024 ** 3);
  });

  it("a file of 4 GiB in the image cannot go into the initramfs, and says so", async () => {
    const files: FileEntry[] = [{ path: "huge", kind: "file", mode: 0o755, uid: 0, gid: 0, mtime: 0, data: { size: 0x100000000, chunks: () => [] } }];
    const r = await code(createBootDisk({ image: { architecture: "amd64", config: { cmd: ["/huge"] }, files }, kernel: fakePe(X64), loader: fakePe(X64), options: { compression: "none" } }));
    expect(r).toMatch(/^cpio_file_too_big: "huge" is 4\.00 GiB.*4 GiB or more cannot go into the initramfs/);
  });

  it("bad options are refused", async () => {
    expect(await t({}, { hostname: "bad host" })).toMatch(/^bad_option: the hostname/);
    expect(await t({}, { askSeconds: 0 })).toMatch(/^bad_option: askSeconds/);
    expect(await t({}, { consoles: ["tty0 evil"] })).toMatch(/^bad_option: the console/);
    expect(await t({}, { extraCmdline: "a\nb" })).toMatch(/^bad_option: extraCmdline/);
    expect(await t({}, { timestamp: 5 })).toMatch(/^bad_option: timestamp/);
    expect(await t({}, { diskGuid: "nope" })).toMatch(/^bad_guid/);
  });
});

// The system's own tools on a whole disk (macOS): read only, on files in a temporary directory; nothing is attached or mounted.
const tool = (name: string): string => (process.platform === "darwin" ? spawnSync("/usr/bin/which", [name], { encoding: "utf8" }).stdout.trim() : "");
describe.runIf(tool("fsck_msdos") !== "" && tool("cpio") !== "")("a whole disk against the system's tools (macOS: file, fsck_msdos on the partition, cpio and gzip on the initramfs)", () => {
  it("`file` sees a GPT disk, fsck_msdos accepts the ESP, gzip -t and cpio -it accept the initramfs and list the image", async () => {
    const { disk, bytes } = await make({}, { compression: "gzip" });
    const dir = tempDir("bootfile-test-");
    const diskPath = join(dir, "disk.img");
    writeFileSync(diskPath, bytes);
    const f = spawnSync("/usr/bin/file", ["-b", diskPath], { encoding: "utf8" }).stdout;
    expect(f).toMatch(/DOS\/MBR boot sector/);
    // hdiutil imageinfo reads the file's partition map without attaching it (nothing is attached or mounted by this test)
    const info = spawnSync("/usr/bin/hdiutil", ["imageinfo", diskPath], { encoding: "utf8" });
    // (on this macOS the command prints the whole map and then exits 1 with "internal error" after a deprecation warning: the status is not used, the map is)
    expect(info.stdout).toContain("partition-scheme: GUID");
    expect(info.stdout).toMatch(/partition-start: 36863\n\s+partition-synthesized: true\n\s+partition-length: 1\n\s+partition-hint: Backup GPT Header/); // the last sector of 36864
    expect(info.stdout).toContain("partition-name: EFI System Partition");
    expect(info.stdout).toContain(`partition-UUID: ${disk.plan.partitionGuid.toUpperCase()}`);
    expect(info.stdout).toContain("partition-hint: C12A7328-F81F-11D2-BA4B-00A0C93EC93B");
    expect(info.stdout).toMatch(/partition-start: 2048\n\s+partition-number: 1\n\s+partition-length: 32768\n/);
    expect(info.stdout).toMatch(/FAT16: BOOTFILE/);
    expect(info.stdout).toMatch(/Total Bytes: 18874368/);
    const { part, fat } = open(bytes);
    const espPath = join(dir, "esp.img");
    writeFileSync(espPath, part);
    const fsck = spawnSync(tool("fsck_msdos"), ["-n", espPath], { encoding: "utf8" });
    expect(fsck.status, `${fsck.stdout}${fsck.stderr}`).toBe(0);
    expect(fsck.stdout).toContain("Phase 3 - Checking for Orphan Clusters");
    const gzPath = join(dir, "initrd.img");
    writeFileSync(gzPath, fat.files.get("initrd.img")!.data);
    expect(spawnSync("/usr/bin/gzip", ["-t", gzPath]).status).toBe(0);
    const raw = join(dir, "initrd.cpio");
    writeFileSync(raw, gunzipSync(fat.files.get("initrd.img")!.data));
    const list = spawnSync(tool("cpio"), ["-it", "-F", raw], { encoding: "utf8" });
    expect(list.status).toBe(0);
    const names = list.stdout.split("\n").filter(Boolean);
    for (const n of [".bootfile/init", ".bootfile/busybox", "dev/console", "usr/sbin/nginx", "init", "etc/passwd"]) expect(names, n).toContain(n);
    expect(names.length).toBe(disk.plan.initramfs.members);
  });
});
