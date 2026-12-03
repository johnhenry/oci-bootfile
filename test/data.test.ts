import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "./helpers/expect.ts";
import { createBootDisk, normalizeVolume, DEFAULT_DATA_BYTES } from "../src/bootfile.ts";
import type { BootfileInput, BootfileOptions } from "../src/bootfile.ts";
import { BootfileError } from "../src/errors.ts";
import { DATA_PARTITION_NAME, ESP_TYPE_GUID, LINUX_DATA_TYPE_GUID, SECTOR, buildGpt, gptTotalSectors } from "../src/gpt.ts";
import { renderDataMount, renderInitScript, runSpecOf } from "../src/init.ts";
import { collect, fakeElf, fakePe, imageFs, layer, tempDir } from "./helpers/fixtures.ts";
import { readCpioRef, readFatRef, readGptRef } from "./helpers/readers.ts";

const MIB = 1024 * 1024;
const X64 = 0x8664;
const SECTORS_PER_MIB = MIB / SECTOR;

describe("GPT with a data partition", () => {
  const make = (esp: number, data: number) => {
    const g = buildGpt({ partitionSectors: esp, diskGuid: "01234567-89ab-cdef-0123-456789abcdef", partitionGuid: "fedcba98-7654-3210-fedc-ba9876543210", data: { sectors: data, guid: "11111111-2222-3333-4444-555555555555" } });
    const d = new Uint8Array(g.totalSectors * SECTOR);
    d.set(g.head, 0);
    d.set(g.tail, d.length - g.tail.length);
    return { g, d };
  };

  it("two entries after each other, aligned to 1 MiB, the right types and names, both headers' and arrays' CRCs and the backup on the last sector (an independent reader checks them)", () => {
    const esp = 16 * SECTORS_PER_MIB, data = 64 * SECTORS_PER_MIB;
    const { g, d } = make(esp, data);
    const r = readGptRef(d);
    expect(r.totalSectors).toBe(gptTotalSectors(esp + data));
    expect(r.entries).toHaveLength(2);
    const [a, b] = r.entries;
    expect([a!.type, a!.first, a!.last]).toEqual([ESP_TYPE_GUID, 2048, 2048 + esp - 1]);
    expect([b!.type, b!.unique, b!.first, b!.last, b!.name]).toEqual([LINUX_DATA_TYPE_GUID, "11111111-2222-3333-4444-555555555555", 2048 + esp, 2048 + esp + data - 1, DATA_PARTITION_NAME]);
    expect(b!.first % 2048).toBe(0);
    expect((b!.last + 1) % 2048).toBe(0);
    expect(a!.last + 1).toBe(b!.first); // no gap, no overlap
    expect(b!.last).toBeLessThan(r.lastUsable + 1);
    expect([g.dataFirstLba, g.dataLastLba]).toEqual([b!.first, b!.last]);
    expect(DATA_PARTITION_NAME).toBe("bootfile-data");
    expect(LINUX_DATA_TYPE_GUID).toBe("0fc63daf-8483-4772-8e79-3d69d8477de4");
  });

  it("a flipped bit in the second entry breaks the array checksum the reader checks, and a partition that is not whole MiB is refused", () => {
    const { d } = make(16 * SECTORS_PER_MIB, 8 * SECTORS_PER_MIB);
    d[2 * SECTOR + 128 + 40]! ^= 1;
    expect(() => readGptRef(d)).toThrow(/array CRC/);
    expect(() => buildGpt({ partitionSectors: 2048, diskGuid: "01234567-89ab-cdef-0123-456789abcdef", partitionGuid: "fedcba98-7654-3210-fedc-ba9876543210", data: { sectors: 1000, guid: "11111111-2222-3333-4444-555555555555" } })).toThrow(/whole number of mebibytes/);
  });

  it("without a data partition the table is what it was: one entry", () => {
    const g = buildGpt({ partitionSectors: 2048, diskGuid: "01234567-89ab-cdef-0123-456789abcdef", partitionGuid: "fedcba98-7654-3210-fedc-ba9876543210" });
    expect(g.dataFirstLba).toBeUndefined();
    expect(g.totalSectors).toBe(gptTotalSectors(2048));
  });
});

describe("volume paths", () => {
  it("are absolute and plain; a trailing slash goes; the machine's own directories are refused", () => {
    expect(normalizeVolume("/var/lib/mysql")).toBe("/var/lib/mysql");
    expect(normalizeVolume("/data/")).toBe("/data");
    for (const bad of ["data", "/", "//", "/a//b", "/a/./b", "/a/../b", "/proc", "/sys/fs", "/dev", "/run/x", "/.bootfile", "/.bootfile/data", "/lib/modules/x", "/a\nb"]) {
      expect(() => normalizeVolume(bad)).toThrow(BootfileError);
    }
    expect(normalizeVolume("/lib/other")).toBe("/lib/other");
    expect(normalizeVolume("/with space/it's")).toBe("/with space/it's");
  });
});

describe("the disk with a data partition", () => {
  async function build(options: BootfileOptions = {}, extra: Partial<BootfileInput> = {}, config: { volumes?: string[] } = { volumes: ["/var/lib/db", "/srv"] }) {
    const { files, close } = await imageFs([layer([{ path: "etc/", type: "dir" }, { path: "bin/true", type: "file", data: "x", mode: 0o755 }])]);
    try {
      const disk = await createBootDisk({
        image: { architecture: "amd64", config: { cmd: ["/bin/true"], ...config }, files },
        kernel: fakePe(X64, 40_000, 1),
        loader: fakePe(X64, 20_000, 2),
        busybox: withApplet(fakeElf(62, [1], 3000, 4), "mke2fs"),
        options: { compression: "none", ...options },
        ...extra,
      });
      return { disk, bytes: await collect(disk.stream()) };
    } finally {
      await close();
    }
  }
  /** A static ELF that mentions an applet's name, as busybox's applet table does. */
  function withApplet(elf: Uint8Array, name: string): Uint8Array {
    const out = new Uint8Array(elf.length);
    out.set(elf);
    out.set(new TextEncoder().encode(name), 1000);
    return out;
  }

  it("is two partitions: the ESP as before and then the data partition, all zeros, the file's size known first and equal to what is streamed", async () => {
    const { disk, bytes } = await build({ data: { bytes: 20 * MIB } });
    expect(bytes.length).toBe(disk.size);
    const gpt = readGptRef(bytes);
    expect(gpt.entries).toHaveLength(2);
    const [esp, data] = gpt.entries;
    expect(esp!.type).toBe(ESP_TYPE_GUID);
    expect(data!.type).toBe(LINUX_DATA_TYPE_GUID);
    expect(data!.name).toBe("bootfile-data");
    expect((data!.last - data!.first + 1) * SECTOR).toBe(20 * MIB);
    expect(disk.plan.data).toEqual({ bytes: 20 * MIB, firstLba: data!.first, partitionGuid: data!.unique, volumes: ["/srv", "/var/lib/db"], required: true });
    expect(disk.plan.diskBytes).toBe(disk.size);
    const part = bytes.subarray(data!.first * SECTOR, (data!.last + 1) * SECTOR);
    expect(part.every((x) => x === 0)).toBe(true); // empty: the init makes the file system on first boot
    // the ESP is the same volume as without a data partition, readable and holding the boot files
    const fat = readFatRef(bytes.subarray(esp!.first * SECTOR, (esp!.last + 1) * SECTOR));
    expect([...fat.files.keys()].sort()).toEqual(["EFI/BOOT/BOOTX64.EFI", "initrd.img", "loader/entries/bootfile.conf", "loader/loader.conf", "vmlinuz"]);
    const script = new TextDecoder().decode(readCpioRef(fat.files.get("initrd.img")!.data).find((m) => m.name === ".bootfile/init")!.data);
    expect(script).toContain("mount_volume '/srv' || data_ok=0\n  mount_volume '/var/lib/db' || data_ok=0");
    expect(script).toContain("data_required=1");
  });

  it("the size is an option with a default and a floor: default 256 MiB, rounded up to a whole MiB, at least 16 MiB; the disk cap still applies", async () => {
    expect((await build({ data: {} })).disk.plan.data!.bytes).toBe(DEFAULT_DATA_BYTES);
    expect(DEFAULT_DATA_BYTES).toBe(256 * MIB);
    expect((await build({ data: { bytes: 17 * MIB + 1 } })).disk.plan.data!.bytes).toBe(18 * MIB);
    await expect(build({ data: { bytes: 4 * MIB } })).rejects.toThrow(/at least 16 MiB/);
    await expect(build({ data: { bytes: 9 * 1024 * MIB } })).rejects.toThrow(/over the limit/);
    const big = await build({ data: { bytes: 9 * 1024 * MIB }, maxDiskBytes: 10 * 1024 * MIB });
    expect(big.disk.size).toBeGreaterThan(9 * 1024 * MIB);
    expect(big.disk.size).toBe(big.disk.plan.diskBytes);
  });

  it("keeps the image's volumes and the ones named, without duplicates, parents first; imageVolumes false drops the image's; none at all is noted", async () => {
    expect((await build({ data: { volumes: ["/var/lib/db/", "/var/lib/db/sub", "/a"] } })).disk.plan.data!.volumes).toEqual(["/a", "/srv", "/var/lib/db", "/var/lib/db/sub"]);
    expect((await build({ data: { volumes: ["/a"], imageVolumes: false } })).disk.plan.data!.volumes).toEqual(["/a"]);
    const none = await build({ data: { imageVolumes: false } });
    expect(none.disk.plan.data!.volumes).toEqual([]);
    expect(none.disk.plan.notes.join(" ")).toContain("no path is kept on it");
    await expect(build({ data: { volumes: ["relative"] } })).rejects.toThrow(/absolute/);
  });

  it("refuses without the init helper, with a busybox that cannot format, and says when no module directory was given", async () => {
    await expect(build({ data: {} }, { busybox: undefined as unknown as Uint8Array })).rejects.toThrow(/no init helper/);
    await expect(build({ data: {} }, { busybox: fakeElf(62, [1], 3000, 4) })).rejects.toThrow(/no mke2fs applet/);
    const r = await build({ data: {} });
    expect(r.disk.plan.notes.join(" ")).toContain("No module directory was supplied");
  });

  it("the data partition changes the identities (the same inputs with and without it are different disks) and the same inputs give the same bytes", async () => {
    const a = await build({ data: { bytes: 16 * MIB } });
    const b = await build({ data: { bytes: 16 * MIB } });
    const c = await build({});
    expect(Buffer.compare(a.bytes, b.bytes)).toBe(0);
    expect(c.disk.plan.diskGuid).not.toBe(a.disk.plan.diskGuid);
    expect(c.disk.plan.data).toBeUndefined();
  });
});

// ---------------------------------------------------------------- the init script's data block, run by a real shell

describe("the data block of the init script, run by a real shell with a fake busybox", () => {
  const sh = existsSync("/bin/sh");

  /** A scratch machine: sysfs with a partition, a device file, an "image" with some files, and a busybox that records mount and mke2fs and keeps a "formatted" flag. */
  function machine(opts: { partition?: boolean; deviceContent?: "blank" | "junk"; formatted?: boolean; cmdline?: string } = {}) {
    const dir = tempDir("bootfile-data-");
    const root = join(dir, "root");
    for (const d of ["sys/class/block/vda1", "sys/class/block/vda2", "dev", "proc", "tmp", "state"]) mkdirSync(join(root, d), { recursive: true });
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(root, "sys/class/block/vda1/uevent"), "MAJOR=253\nMINOR=1\nDEVNAME=vda1\nDEVTYPE=partition\nPARTN=1\nPARTNAME=EFI System Partition\n");
    if (opts.partition !== false) writeFileSync(join(root, "sys/class/block/vda2/uevent"), "MAJOR=253\nMINOR=2\nDEVNAME=vda2\nDEVTYPE=partition\nPARTN=2\nPARTNAME=bootfile-data\n");
    else writeFileSync(join(root, "sys/class/block/vda2/uevent"), "DEVNAME=vda2\nPARTN=2\nPARTNAME=other\n");
    const content = new Uint8Array(1024 * 1024);
    if (opts.deviceContent === "junk") content.set(new TextEncoder().encode("NTFS    junk"), 4000);
    writeFileSync(join(root, "dev/vda2"), content);
    writeFileSync(join(root, "proc/cmdline"), (opts.cmdline ?? "console=ttyS0 rdinit=/.bootfile/init") + "\n");
    // the "image": a volume path with files in it, and one that is absent
    mkdirSync(join(root, "var/lib/db"), { recursive: true });
    writeFileSync(join(root, "var/lib/db/seed.txt"), "from the image\n");
    mkdirSync(join(root, "etc"), { recursive: true });
    if (opts.formatted) writeFileSync(join(dir, "state/formatted"), "");
    writeFileSync(join(dir, "bb"), `#!/bin/sh
cmd=$1; shift
state=${dir}/state
case $cmd in
  mount)
    echo "mount $*" >> ${dir}/calls
    case "$*" in
      *"-o bind"*) exit 0;;
      *) [ -e $state/formatted ] && exit 0; echo "wrong fs type" >&2; exit 32;;
    esac;;
  mke2fs) echo "mke2fs $*" >> ${dir}/calls; [ -e $state/mkfs-fails ] && { echo "boom" >&2; exit 1; }; : > $state/formatted; exit 0;;
  umount) echo "umount $*" >> ${dir}/calls; exit 0;;
  sleep) exit 0;;
  *) exec "$cmd" "$@";;
esac
`);
    chmodSync(join(dir, "bb"), 0o755);
    return { dir, root, calls: (): string[] => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").split("\n").filter((l) => l) : []) };
  }

  /** Run the data block (volumes under the scratch root) and report the shell's output and the variables it ended with. */
  function run(m: ReturnType<typeof machine>, volumes: string[], extra: { required?: boolean; wait?: number } = {}): { out: string; status: number | null; ok: string; required: string } {
    const body = renderDataMount({ volumes, required: extra.required ?? true, waitSeconds: extra.wait ?? 1 }, m.root).join("\n").replaceAll("/tmp/mkfs.out", `${m.root}/tmp/mkfs.out`).replaceAll("/tmp/mount.err", `${m.root}/tmp/mount.err`);
    const file = join(m.dir, "block.sh");
    writeFileSync(file, `bb=${m.dir}/bb\nsay() { echo "[bootfile] $*"; }\n${body}\necho "ok=$data_ok required=$data_required"\n`);
    const r = spawnSync(process.env.TEST_SH ?? "/bin/sh", [file], { encoding: "utf8" });
    const last = r.stdout.trim().split("\n").pop()!;
    return { out: r.stdout + r.stderr, status: r.status, ok: /ok=(\d)/.exec(last)?.[1] ?? "?", required: /required=(\d)/.exec(last)?.[1] ?? "?" };
  }
  const V = (m: ReturnType<typeof machine>): string => `${m.root}/var/lib/db`;

  describe.runIf(sh)("with /bin/sh", () => {
    it("first boot: the partition is found by its name, is empty, so it is formatted once (ext2, labelled), mounted, and the volume is made from the image's own files and bound", () => {
      const m = machine();
      try {
        const r = run(m, ["/var/lib/db"]);
        expect(r.out).toContain("is empty: making an ext2 file system on it (first boot)");
        expect(r.out).toContain("formatted and mounted");
        expect(r.out).toContain("new on the data partition, started from the files the image has there");
        expect([r.ok, r.required]).toEqual(["1", "1"]);
        const c = m.calls();
        expect(c.filter((x) => x.startsWith("mke2fs"))).toEqual([`mke2fs -F -m 0 -b 4096 -L bootfile-data ${m.root}/dev/vda2`]);
        expect(c.filter((x) => x.startsWith("mount"))).toEqual([
          `mount -t ext2 ${m.root}/dev/vda2 ${m.root}/.bootfile/data`, // tried first: nothing there yet
          `mount -t ext4 ${m.root}/dev/vda2 ${m.root}/.bootfile/data`,
          `mount -t ext2 ${m.root}/dev/vda2 ${m.root}/.bootfile/data`, // after mke2fs
          `mount -o bind ${m.root}/.bootfile/data/volumes${V(m)} ${V(m)}`,
        ]);
        // the volume on the data partition started as a copy of what the image has at that path
        expect(readFileSync(join(m.root, ".bootfile/data/volumes", V(m), "seed.txt"), "utf8")).toBe("from the image\n");
        expect(existsSync(join(m.root, ".bootfile/data/.seed"))).toBe(false); // no scratch left
      } finally { rmSync(m.dir, { recursive: true, force: true }); }
    });

    it("a later boot: the file system is there, so it is mounted as it is: no mke2fs, no second copy of the image's files over what the volume holds now", () => {
      const m = machine({ formatted: true });
      try {
        // the volume already exists on the data partition and has been changed since the first boot
        mkdirSync(join(m.root, ".bootfile/data/volumes", V(m)), { recursive: true });
        writeFileSync(join(m.root, ".bootfile/data/volumes", V(m), "seed.txt"), "changed by the application\n");
        writeFileSync(join(m.root, ".bootfile/data/volumes", V(m), "new.txt"), "written at runtime\n");
        const r = run(m, ["/var/lib/db"]);
        expect(r.out).toContain("mounted, it already holds a file system");
        expect(r.out).not.toContain("making an ext2");
        expect(r.out).not.toContain("new on the data partition");
        expect(m.calls().some((x) => x.startsWith("mke2fs"))).toBe(false);
        expect(readFileSync(join(m.root, ".bootfile/data/volumes", V(m), "seed.txt"), "utf8")).toBe("changed by the application\n");
        expect(readFileSync(join(m.root, ".bootfile/data/volumes", V(m), "new.txt"), "utf8")).toBe("written at runtime\n");
        expect(r.ok).toBe("1");
        expect(m.calls().filter((x) => x.startsWith("mount -o bind"))).toHaveLength(1);
      } finally { rmSync(m.dir, { recursive: true, force: true }); }
    });

    it("a volume the image does not have is made empty and its mount point is created; two volumes are bound in the order given", () => {
      const m = machine({ formatted: true });
      try {
        const r = run(m, ["/srv", "/srv/sub", "/var/lib/db"]);
        expect(r.ok).toBe("1");
        expect(existsSync(join(m.root, "srv/sub"))).toBe(true);
        expect(readdirSync(join(m.root, ".bootfile/data/volumes/" + m.root + "/srv"))).toEqual(["sub"]);
        expect(m.calls().filter((x) => x.startsWith("mount -o bind")).map((x) => x.split(" ")[3]!.replace(m.root, ""))).toEqual(["/srv", "/srv/sub", "/var/lib/db"].map((p) => `/.bootfile/data/volumes${m.root}${p}`));
      } finally { rmSync(m.dir, { recursive: true, force: true }); }
    });

    it("a partition with something on it that cannot be mounted is NOT formatted, and the data is reported unusable", () => {
      const m = machine({ deviceContent: "junk" });
      try {
        const r = run(m, ["/var/lib/db"]);
        expect(r.out).toContain("holds something that is not a file system this kernel can mount; NOT formatting it");
        expect(m.calls().some((x) => x.startsWith("mke2fs"))).toBe(false);
        expect(r.ok).toBe("0");
      } finally { rmSync(m.dir, { recursive: true, force: true }); }
    });

    it("no partition of that name: said after the wait, unusable, nothing mounted; and a failing mke2fs leaves it unusable with its message", () => {
      const none = machine({ partition: false });
      try {
        const r = run(none, ["/var/lib/db"], { wait: 2 });
        expect(r.out).toContain("data partition: none found (waited 2s");
        expect(r.ok).toBe("0");
        expect(none.calls().filter((x) => x.startsWith("mount"))).toEqual([]);
      } finally { rmSync(none.dir, { recursive: true, force: true }); }
      const bad = machine();
      try {
        writeFileSync(join(bad.dir, "state/mkfs-fails"), "");
        const r = run(bad, ["/var/lib/db"]);
        expect(r.out).toContain("mke2fs failed: boom");
        expect(r.ok).toBe("0");
      } finally { rmSync(bad.dir, { recursive: true, force: true }); }
    });

    it("bootfile.data=<device> on the kernel command line names the partition directly", () => {
      const m = machine({ partition: false, cmdline: "console=ttyS0 bootfile.data=PLACEHOLDER" });
      try {
        writeFileSync(join(m.root, "proc/cmdline"), `console=ttyS0 bootfile.data=${m.root}/dev/vda2\n`);
        const r = run(m, []);
        expect(r.out).toContain("is empty: making an ext2 file system on it");
        expect(r.ok).toBe("1");
      } finally { rmSync(m.dir, { recursive: true, force: true }); }
    });

    it("a volume path that is a symbolic link or a file in the image is refused for that volume only", () => {
      const m = machine({ formatted: true });
      try {
        spawnSync("ln", ["-s", "var", join(m.root, "lnk")]);
        writeFileSync(join(m.root, "afile"), "x");
        const r = run(m, ["/lnk", "/afile", "/var/lib/db"]);
        expect(r.out).toContain("is not a directory in the image");
        expect(m.calls().filter((x) => x.startsWith("mount -o bind"))).toHaveLength(1);
        expect(r.ok).toBe("0");
      } finally { rmSync(m.dir, { recursive: true, force: true }); }
    });
  });

  it("in the whole script: the command is started only when the data is usable, unless the data is optional; the volumes are unmounted before power off; and it is valid shell", () => {
    const spec = runSpecOf({ cmd: ["/bin/true"] }, { hostname: "h" });
    for (const required of [true, false]) {
      const text = renderInitScript(spec, { hostname: "h", network: "dhcp", onExit: "poweroff", askSeconds: 5, data: { volumes: ["/a", "/a/b"], required, waitSeconds: 9 } });
      expect(text).toContain('if [ "$data_ok" = 1 ] || [ "$data_required" = 0 ]; then');
      expect(text).toContain(required ? "data_required=1" : "data_required=0");
      expect(text.indexOf("mount_volume '/a/b'")).toBeGreaterThan(text.indexOf("mount_volume '/a' "));
      expect(text.indexOf("umount '/a/b'")).toBeLessThan(text.indexOf("umount '/a' "));
      expect(text.indexOf("umount '/a' ")).toBeLessThan(text.indexOf("poweroff -f"));
      expect(text.indexOf("-ge 9")).toBeGreaterThan(0);
      const dir = tempDir("bootfile-syntax-");
      writeFileSync(join(dir, "s.sh"), text);
      const r = spawnSync("/bin/sh", ["-n", join(dir, "s.sh")], { encoding: "utf8" });
      rmSync(dir, { recursive: true, force: true });
      expect(r.status).toBe(0);
    }
    const plain = renderInitScript(spec, { hostname: "h", network: "dhcp", onExit: "poweroff", askSeconds: 5 });
    expect(plain).not.toContain("data_ok");
    expect(plain).not.toContain("bootfile-data");
  });
});
