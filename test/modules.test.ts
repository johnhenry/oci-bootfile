import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "./helpers/expect.ts";
import { createBootDisk } from "../src/bootfile.ts";
import type { BootfileInput, BootfileOptions } from "../src/bootfile.ts";
import { BootfileError } from "../src/errors.ts";
import { renderInitScript, renderModuleLoader, runSpecOf } from "../src/init.ts";
import { loadOrder, moduleName, parseModules, planModules } from "../src/modules.ts";
import type { ModuleSource } from "../src/modules.ts";
import { collect, fakeElf, fakePe, imageFs, layer, pattern, tempDir } from "./helpers/fixtures.ts";
import { readCpioRef, readFatRef, readGptRef } from "./helpers/readers.ts";

const haveXz = spawnSync("xz", ["--version"]).status === 0;
const itXz = haveXz ? it : it.skip;
const xz = (d: Uint8Array): Uint8Array => new Uint8Array(spawnSync("xz", ["-c", "--check=crc32"], { input: d, maxBuffer: 1 << 28 }).stdout);

/** A module-shaped file: ELF magic, then a pattern. */
const ko = (seed: number, size = 3000): Uint8Array => { const b = pattern(size, seed); b.set([0x7f, 0x45, 0x4c, 0x46]); return b; };

// What depmod writes: each line lists the module's dependencies from the nearest to the deepest, which is the order a tool reads BACK TO FRONT to load.
const DEP = [
  "kernel/net/core/failover.ko.xz:",
  "kernel/drivers/net/net_failover.ko.xz: kernel/net/core/failover.ko.xz",
  "kernel/drivers/net/virtio_net.ko.xz: kernel/drivers/net/net_failover.ko.xz kernel/net/core/failover.ko.xz",
  "kernel/drivers/net/ethernet/intel/e1000/e1000.ko.xz:",
  "kernel/drivers/net/ethernet/realtek/r8169.ko.xz: kernel/drivers/net/phy/libphy.ko.xz kernel/drivers/net/mdio_devres.ko.xz",
  "kernel/drivers/net/phy/libphy.ko.xz:",
  "kernel/drivers/net/mdio_devres.ko.xz: kernel/drivers/net/phy/libphy.ko.xz",
  "kernel/fs/jbd2/jbd2.ko.xz:",
  "kernel/fs/mbcache.ko.xz:",
  "kernel/lib/crc16.ko.xz:",
  "kernel/fs/ext4/ext4.ko.xz: kernel/fs/jbd2/jbd2.ko.xz kernel/lib/crc16.ko.xz kernel/fs/mbcache.ko.xz",
  "kernel/crypto/crc32c_generic.ko.xz:",
  "kernel/drivers/usb/storage/usb-storage.ko.xz: kernel/drivers/scsi/scsi_mod.ko.xz",
  "kernel/drivers/scsi/scsi_mod.ko.xz:",
  "",
].join("\n");
const ALIAS = [
  "# alias file",
  "alias pci:v00008086d0000100Esv*sd*bc*sc*i* e1000",
  "alias pci:v00008086d00001004sv*sd*bc*sc*i* e1000",
  "alias virtio:d00000001v* virtio_net",
  "alias pci:v000010ECd00008168sv*sd*bc*sc*i* r8169",
  "alias usb:v*p*d*dc*dsc*dp*ic08isc06ip50in* usb_storage",
  "alias crypto-crc32c crc32c_generic",
  "alias fs-ext4 ext4",
  "alias pci:v00001234d*sv*sd*bc*sc*i* e1000e",
  "alias weird:with'quote virtio_net",
  "",
].join("\n");
const BUILTIN = "kernel/drivers/virtio/virtio_pci.ko\nkernel/drivers/scsi/sd_mod.ko\n";

function source(compress: "xz" | "gz" | "none" = "none", over: Partial<ModuleSource> = {}): ModuleSource & { reads: string[] } {
  const reads: string[] = [];
  const paths = DEP.split("\n").filter((l) => l).map((l) => l.slice(0, l.indexOf(":")));
  const content = new Map(paths.map((p, i) => [p, ko(i + 1, 3000 + i * 10)]));
  const dep = compress === "xz" ? DEP : DEP.replace(/\.ko\.xz/g, compress === "gz" ? ".ko.gz" : ".ko");
  return {
    release: "6.12.117+deb13-amd64",
    dep,
    alias: ALIAS,
    builtin: BUILTIN,
    reads,
    async read(path) {
      reads.push(path);
      const orig = [...content.keys()].find((p) => p.replace(/\.ko\.xz$/, "") === path.replace(/\.ko(\.gz|\.xz)?$/, ""))!;
      const raw = content.get(orig)!;
      return compress === "xz" ? xz(raw) : compress === "gz" ? new Uint8Array(gzipSync(raw)) : raw;
    },
    ...over,
  };
}
const original = (src: ModuleSource, path: string): Uint8Array => {
  const i = DEP.split("\n").filter((l) => l).map((l) => l.slice(0, l.indexOf(":"))).indexOf(path.replace(/\.ko(\.gz)?$/, ".ko.xz"));
  return ko(i + 1, 3000 + i * 10);
};

describe("module names and the dependency order", () => {
  it("a module's name is its file's base name without .ko and compression suffixes, - written _", () => {
    expect(moduleName("kernel/drivers/usb/storage/usb-storage.ko.xz")).toBe("usb_storage");
    expect(moduleName("kernel/x/e1000.ko")).toBe("e1000");
    expect(moduleName("kernel/x/a-b-c.ko.gz")).toBe("a_b_c");
    expect(moduleName("kernel/x/y.ko.zst")).toBe("y");
  });

  it("loads dependencies first whatever order modules.dep lists them in (it lists them nearest first, to be read back to front)", () => {
    const t = parseModules({ dep: DEP, alias: ALIAS, builtin: BUILTIN });
    expect(loadOrder(t, t.byName.get("virtio_net")!).map(moduleName)).toEqual(["failover", "net_failover", "virtio_net"]);
    expect(loadOrder(t, t.byName.get("r8169")!).map(moduleName)).toEqual(["libphy", "mdio_devres", "r8169"]);
    const ext4 = loadOrder(t, t.byName.get("ext4")!).map(moduleName);
    expect(ext4[ext4.length - 1]).toBe("ext4");
    expect(ext4.sort()).toEqual(["crc16", "ext4", "jbd2", "mbcache"]);
  });

  it("is right even if a line lists its dependencies in the wrong order, and does not loop on a cycle", () => {
    const t = parseModules({ dep: "a.ko: c.ko b.ko\nb.ko: c.ko\nc.ko:\n" });
    expect(loadOrder(t, "a.ko")).toEqual(["c.ko", "b.ko", "a.ko"]);
    const cyc = parseModules({ dep: "a.ko: b.ko\nb.ko: a.ko\n" });
    expect(loadOrder(cyc, "a.ko")).toEqual(["b.ko", "a.ko"]);
  });

  it("refuses an index that is empty, malformed or names a dependency it has no line for", () => {
    expect(() => parseModules({ dep: "" })).toThrow(/lists no module/);
    expect(() => parseModules({ dep: "no colon here\n" })).toThrow(/path: dependencies/);
    const t = parseModules({ dep: "a.ko: ghost.ko\n" });
    expect(() => loadOrder(t, "a.ko")).toThrow(/no line for it/);
  });
});

describe("planModules", () => {
  it("picks the modules asked for with their dependencies, unpacks them, and writes the subset indexes with the unpacked names", async () => {
    const src = source("none");
    const p = await planModules(src, { load: ["virtio-net"], autoload: ["e1000"] });
    expect(p.files.map((f) => f.name)).toEqual(["failover", "net_failover", "virtio_net", "e1000"]);
    expect(src.reads.sort()).toEqual(["kernel/drivers/net/ethernet/intel/e1000/e1000.ko", "kernel/drivers/net/net_failover.ko", "kernel/drivers/net/virtio_net.ko", "kernel/net/core/failover.ko"]);
    const e = p.entries("lib", 1700000000);
    const by = new Map(e.map((x) => [x.path, x]));
    const base = "lib/modules/6.12.117+deb13-amd64";
    expect([...by.keys()].sort()).toEqual([`${base}/kernel/drivers/net/ethernet/intel/e1000/e1000.ko`, `${base}/kernel/drivers/net/net_failover.ko`, `${base}/kernel/drivers/net/virtio_net.ko`, `${base}/kernel/net/core/failover.ko`, `${base}/modules.alias`, `${base}/modules.builtin`, `${base}/modules.dep`].sort());
    const text = (path: string): string => new TextDecoder().decode(by.get(`${base}/${path}`)!.data as Uint8Array);
    expect(text("modules.dep")).toBe("kernel/net/core/failover.ko:\nkernel/drivers/net/net_failover.ko: kernel/net/core/failover.ko\nkernel/drivers/net/virtio_net.ko: kernel/drivers/net/net_failover.ko kernel/net/core/failover.ko\nkernel/drivers/net/ethernet/intel/e1000/e1000.ko:\n");
    expect(text("modules.alias")).toContain("alias virtio:d00000001v* virtio_net");
    expect(text("modules.alias")).not.toContain("r8169");
    expect(text("modules.builtin")).toBe(BUILTIN);
    for (const x of e) expect([x.kind, x.mode, x.uid, x.gid, x.mtime]).toEqual(["file", 0o644, 0, 0, 1700000000]);
    expect(p.bytes).toBe(p.files.reduce((n, f) => n + f.size, 0));
  });

  itXz("unpacks .ko.xz files to the original bytes", async () => {
    const p = await planModules(source("xz"), { load: ["ext4"] });
    for (const x of p.entries("lib", 0)) {
      if (!x.path.endsWith(".ko")) continue;
      expect(Buffer.compare(x.data as Uint8Array, original(source("xz"), x.path.replace(/^lib\/modules\/[^/]+\//, "")))).toBe(0);
    }
    expect(p.files.map((f) => f.path).sort()).toEqual(["kernel/fs/ext4/ext4.ko", "kernel/fs/jbd2/jbd2.ko", "kernel/fs/mbcache.ko", "kernel/lib/crc16.ko"]);
  });

  it("unpacks .ko.gz files", async () => {
    const p = await planModules(source("gz"), { load: ["e1000"] });
    expect(Buffer.compare(p.entries("lib", 0)[0]!.data as Uint8Array, original(source("gz"), "kernel/drivers/net/ethernet/intel/e1000/e1000.ko.gz"))).toBe(0);
  });

  it("refuses a zstd module in words, a module that is not ELF, and a name the kernel does not have; notes a built-in module and a missing optional one", async () => {
    const zst = source("none", { dep: "kernel/a.ko.zst:\n", read: async () => new Uint8Array(10) });
    await expect(planModules(zst, { load: ["a"] })).rejects.toThrow(/zstd/);
    const notElf = source("none", { read: async () => new Uint8Array(50) });
    await expect(planModules(notElf, { load: ["e1000"] })).rejects.toThrow(/not an ELF/);
    await expect(planModules(source("none"), { load: ["nonesuch"] })).rejects.toThrow(/"nonesuch" is not in this kernel's modules.dep/);
    await expect(planModules(source("none"), { load: ["bad name"] })).rejects.toThrow(/letters, digits/);
    const p = await planModules(source("none"), { load: ["virtio_pci"], optionalLoad: ["e1000e", "ext4"], optionalAutoload: ["igb"] });
    expect(p.notes.join("\n")).toContain("module virtio_pci is built into the kernel");
    expect(p.notes.join("\n")).toContain("module e1000e (load) is not in this kernel's module directory");
    expect(p.notes.join("\n")).toContain("module igb (load when its hardware is present) is not in this kernel");
    expect(p.script.load).toEqual(["ext4"]);
  });

  it("autoload patterns come from modules.alias; an alias with characters the shell script cannot carry is left out and said so; a module with no alias is said so", async () => {
    const p = await planModules(source("none"), { autoload: ["virtio_net", "e1000", "mbcache"], optionalAutoload: ["crc32c_generic"] });
    expect(p.script.autoload).toEqual([{ name: "crc32c_generic", patterns: ["crypto-crc32c"] }, { name: "virtio_net", patterns: ["virtio:d00000001v*"] }, { name: "e1000", patterns: ["pci:v00008086d0000100Esv*sd*bc*sc*i*", "pci:v00008086d00001004sv*sd*bc*sc*i*"] }]);
    expect(p.notes.join("\n")).toContain("module virtio_net: 1 alias patterns have characters this version does not carry");
    expect(p.notes.join("\n")).toContain("module mbcache has no alias in modules.alias");
    const noAlias = await planModules(source("none", { alias: undefined }), { autoload: ["e1000"] });
    expect(noAlias.notes.join("\n")).toContain("no modules.alias was given");
  });

  it("refuses a module path with characters it cannot carry into the script, or one that leaves the directory", async () => {
    await expect(planModules(source("none", { dep: "kernel/a b.ko:\n" }), { load: ["a b"] })).rejects.toThrow();
    await expect(planModules(source("none", { dep: "../evil.ko:\n" }), { load: ["evil"] })).rejects.toThrow(/relative|characters/);
  });
});

describe("the module part of the init script, run by a real shell", () => {
  const sh = existsSync("/bin/sh");
  /** Run the generated loader with a fake busybox (insmod, cat, sleep) and a fake /sys/bus holding the given modalias files. Returns the insmod calls in order. */
  async function run(modalias: Record<string, string>, req: Parameters<typeof planModules>[1]): Promise<{ calls: string[]; out: string }> {
    const dir = tempDir("bootfile-modules-");
    try {
      const plan = await planModules(source("none"), req);
      for (const [rel, text] of Object.entries(modalias)) {
        mkdirSync(join(dir, "sys/bus", rel, ".."), { recursive: true });
        writeFileSync(join(dir, "sys/bus", rel), text + "\n");
      }
      const bb = join(dir, "bb");
      writeFileSync(bb, `#!/bin/sh\ncmd=$1; shift\ncase $cmd in insmod) echo "$@" >> ${dir}/calls; exit 0;; cat) exec cat "$@";; sleep) exit 0;; esac\n`);
      chmodSync(bb, 0o755);
      const body = renderModuleLoader(plan.script).join("\n").replaceAll("/sys/bus/", `${dir}/sys/bus/`);
      writeFileSync(join(dir, "loader.sh"), `bb=${bb}\nsay() { echo "[bootfile] $*"; }\n${body}\necho done\n`);
      const r = spawnSync("/bin/sh", [join(dir, "loader.sh")], { encoding: "utf8" });
      expect(r.status).toBe(0);
      const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").split("\n").filter((l) => l).map((l) => l.replace(/^.*\/modules\/[^/]+\//, "").replace(/^\S*\//, (m) => m)) : [];
      return { calls, out: r.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const MD = "/lib/modules/6.12.117+deb13-amd64/";

  describe.runIf(sh)("with /bin/sh", () => {
    it("loads the named modules at once, each file once, dependencies first", async () => {
      const r = await run({}, { load: ["virtio_net", "net_failover", "ext4"] });
      expect(r.calls.map((c) => c.replace(MD, ""))).toEqual([
        "kernel/net/core/failover.ko", "kernel/drivers/net/net_failover.ko", "kernel/drivers/net/virtio_net.ko",
        "kernel/fs/jbd2/jbd2.ko", "kernel/lib/crc16.ko", "kernel/fs/mbcache.ko", "kernel/fs/ext4/ext4.ko",
      ]);
      expect(r.out).toContain("[bootfile] loaded module virtio_net.ko");
      expect(r.out.trimEnd().endsWith("done")).toBe(true);
    });

    it("loads a module for a device that is there (its modalias matches a pattern) and not for one that is not", async () => {
      const r = await run({ "pci/devices/0000:00:03.0/modalias": "pci:v00008086d0000100Esv00008086sd0000001Ebc02sc00i00", "pci/devices/0000:00:01.0/modalias": "pci:v00001234d00001111sv00001AF4sd00001100bc03sc00i00" }, { autoload: ["e1000", "r8169", "virtio_net"] });
      expect(r.calls.map((c) => c.replace(MD, ""))).toEqual(["kernel/drivers/net/ethernet/intel/e1000/e1000.ko"]);
    });

    it("a virtio device loads virtio_net with its dependencies", async () => {
      const r = await run({ "virtio/devices/virtio0/modalias": "virtio:d00000001v00001AF4" }, { optionalAutoload: ["virtio_net", "igb"] });
      expect(r.calls.map((c) => c.replace(MD, ""))).toEqual(["kernel/net/core/failover.ko", "kernel/drivers/net/net_failover.ko", "kernel/drivers/net/virtio_net.ko"]);
    });

    it("two devices served by one module load it once; no devices load nothing", async () => {
      const two = await run({ "pci/devices/a/modalias": "pci:v00008086d0000100Esv0sd0bc0sc0i0", "pci/devices/b/modalias": "pci:v00008086d00001004sv0sd0bc0sc0i0" }, { autoload: ["e1000"] });
      expect(two.calls).toHaveLength(1);
      const none = await run({}, { autoload: ["e1000"] });
      expect(none.calls).toHaveLength(0);
    });
  });

  it("the generated script is valid shell, with and without modules", async () => {
    const plan = await planModules(source("none"), { load: ["ext4"], autoload: ["virtio_net", "e1000"] });
    const spec = runSpecOf({ cmd: ["/bin/true"] }, { hostname: "h" });
    for (const modules of [plan.script, undefined]) {
      const text = renderInitScript(spec, { hostname: "h", network: "dhcp", onExit: "poweroff", askSeconds: 5, modules });
      const dir = tempDir("bootfile-syntax-");
      writeFileSync(join(dir, "s.sh"), text);
      const r = spawnSync("/bin/sh", ["-n", join(dir, "s.sh")], { encoding: "utf8" });
      rmSync(dir, { recursive: true, force: true });
      expect(r.status).toBe(0);
    }
  });
});

describe("the disk with modules", () => {
  const X64 = 0x8664;
  async function build(options: BootfileOptions = {}, extra: Partial<BootfileInput> = {}): Promise<{ plan: Awaited<ReturnType<typeof createBootDisk>>["plan"]; names: Map<string, ReturnType<typeof readCpioRef>[number]> }> {
    const { files, close } = await imageFs([layer([{ path: "etc/", type: "dir" }, { path: "bin/true", type: "file", data: "x", mode: 0o755 }])]);
    try {
      const disk = await createBootDisk({ image: { architecture: "amd64", config: { cmd: ["/bin/true"] }, files }, kernel: fakePe(X64, 40_000, 1), loader: fakePe(X64, 20_000, 2), busybox: fakeElf(62, [1], 3000, 4), modules: source("none"), options: { compression: "none", ...options }, ...extra });
      const bytes = await collect(disk.stream());
      const gpt = readGptRef(bytes);
      const part = bytes.subarray(gpt.entries[0]!.first * 512, (gpt.entries[0]!.last + 1) * 512);
      const members = readCpioRef(readFatRef(part).files.get("initrd.img")!.data);
      return { plan: disk.plan, names: new Map(members.map((m) => [m.name, m])) };
    } finally {
      await close();
    }
  }

  it("puts the modules, the subset index files and /sbin/modprobe in the initramfs; the script loads the network card modules before DHCP", async () => {
    const { plan, names } = await build();
    expect(plan.modules?.release).toBe("6.12.117+deb13-amd64");
    expect(plan.modules?.autoload).toEqual(["virtio_net", "e1000", "r8169"]); // the defaults this kernel has
    expect(names.has("lib/modules/6.12.117+deb13-amd64/kernel/drivers/net/virtio_net.ko")).toBe(true);
    expect(names.has("lib/modules/6.12.117+deb13-amd64/modules.dep")).toBe(true);
    expect(names.get("sbin/modprobe")?.mode).toBe(0o120777);
    const script = new TextDecoder().decode(names.get(".bootfile/init")!.data);
    expect(script.indexOf("settle_modules")).toBeGreaterThan(0);
    expect(script.indexOf("loadname")).toBeLessThan(script.indexOf("udhcpc"));
    expect(plan.notes.join(" ")).toContain("module e1000e (load when its hardware is present) is not in this kernel");
  });

  it("network none loads no default modules; named modules and no defaults work", async () => {
    expect((await build({ network: "none" })).plan.modules?.autoload).toEqual([]);
    const r = await build({ modules: { load: ["ext4"], defaults: false } });
    expect(r.plan.modules?.load).toEqual(["ext4"]);
    expect(r.plan.modules?.autoload).toEqual([]);
  });

  it("follows the image's /lib when it is a link (/lib -> usr/lib), and refuses modules without the helper or over an existing directory", async () => {
    const { files, close } = await imageFs([layer([{ path: "usr/", type: "dir" }, { path: "usr/lib/", type: "dir" }, { path: "usr/sbin/", type: "dir" }, { path: "lib", type: "symlink", linkpath: "usr/lib" }, { path: "sbin", type: "symlink", linkpath: "usr/sbin" }, { path: "bin/true", type: "file", data: "x", mode: 0o755 }])]);
    try {
      const base = { image: { architecture: "amd64", config: { cmd: ["/bin/true"] }, files }, kernel: fakePe(X64, 40_000, 1), loader: fakePe(X64, 20_000, 2), modules: source("none") };
      const disk = await createBootDisk({ ...base, busybox: fakeElf(62, [1], 3000, 4), options: { compression: "none" } });
      const bytes = await collect(disk.stream());
      const g = readGptRef(bytes);
      const names = readCpioRef(readFatRef(bytes.subarray(g.entries[0]!.first * 512, (g.entries[0]!.last + 1) * 512)).files.get("initrd.img")!.data).map((m) => m.name);
      expect(names).toContain("usr/lib/modules/6.12.117+deb13-amd64/kernel/drivers/net/virtio_net.ko");
      expect(names).toContain("usr/sbin/modprobe");
      expect(names).not.toContain("lib/modules/6.12.117+deb13-amd64/modules.dep");
      await expect(createBootDisk({ ...base, options: { compression: "none" } })).rejects.toThrow(/no init helper/);
      await expect(createBootDisk({ ...base, busybox: fakeElf(62, [1], 3000, 4), options: { modules: { load: ["e1000"] } }, modules: undefined as unknown as ModuleSource })).rejects.toThrow(BootfileError);
    } finally {
      await close();
    }
  });
});
