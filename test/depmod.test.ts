import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "./helpers/expect.ts";
import { depmod, readModinfo } from "../src/depmod.ts";
import type { ModuleFile } from "../src/depmod.ts";
import { BootfileError } from "../src/errors.ts";
import { loadOrder, parseModules, planModules } from "../src/modules.ts";
import type { ModuleSource } from "../src/modules.ts";
import { elfModule, mod } from "./helpers/elfmod.ts";

const haveXz = spawnSync("xz", ["--version"]).status === 0;
const itXz = haveXz ? it : it.skip;
const xz = (d: Uint8Array): Uint8Array => new Uint8Array(spawnSync("xz", ["-c", "--check=crc32"], { input: d, maxBuffer: 1 << 28 }).stdout);
const code = (f: () => unknown): string => { try { f(); } catch (e) { return e instanceof BootfileError ? e.code : String(e); } return "no error"; };

describe("reading a module's .modinfo", () => {
  it("depends, alias, name and softdep come out; the rest is ignored; the machine is the ELF's (x86-64 and arm64)", () => {
    for (const machine of [62, 183]) {
      const i = readModinfo(mod(["license=GPL", "depends=net_failover,failover", "alias=virtio:d00000001v*", "alias=pci:v00001AF4d00001000sv*sd*bc*sc*i*", "name=virtio_net", "softdep=pre: a b post: c", "vermagic=6.12.117 SMP"], { machine }));
      expect(i).toEqual({ name: "virtio_net", depends: ["net_failover", "failover"], aliases: ["virtio:d00000001v*", "pci:v00001AF4d00001000sv*sd*bc*sc*i*"], softdeps: ["pre: a b post: c"], machine, hasModinfo: true });
    }
  });

  it("an empty depends= gives none; names written with a dash are written with an underscore; a value may hold an equals sign", () => {
    const i = readModinfo(mod(["depends=", "alias=a=b"]));
    expect(i.depends).toEqual([]);
    expect(i.aliases).toEqual(["a=b"]);
    expect(readModinfo(mod(["depends=usb-storage,scsi_mod"])).depends).toEqual(["usb_storage", "scsi_mod"]);
  });

  it("a section that does not end in a NUL still gives its last string; a module with no .modinfo (or no section headers) gives nothing", () => {
    expect(readModinfo(elfModule({ modinfo: ["depends=a"], rawTail: new TextEncoder().encode("alias=last") })).aliases).toEqual(["last"]);
    expect(readModinfo(elfModule({ noModinfo: true }))).toEqual({ depends: [], aliases: [], softdeps: [], machine: 62, hasModinfo: false });
    const none = elfModule({ modinfo: ["depends=a"] });
    new DataView(none.buffer).setBigUint64(40, 0n, true); // e_shoff = 0
    expect(readModinfo(none).depends).toEqual([]);
  });

  it("finds .modinfo past a section that has no bytes in the file (NOBITS), and with the extended section numbering", () => {
    expect(readModinfo(elfModule({ modinfo: ["depends=x"], bss: true })).depends).toEqual(["x"]);
    expect(readModinfo(elfModule({ modinfo: ["depends=x", "alias=y"], extended: true })).aliases).toEqual(["y"]);
  });

  it("refuses big endian, 32 bit, something that is not ELF, and damaged tables, each in words", () => {
    expect(code(() => readModinfo(elfModule({ dataEncoding: 2 })))).toBe("module_big_endian");
    expect(() => readModinfo(elfModule({ dataEncoding: 2 }), "the module x.ko")).toThrow(/big-endian.*only little-endian/);
    expect(code(() => readModinfo(elfModule({ elfClass: 1 })))).toBe("module_elf32");
    expect(code(() => readModinfo(new Uint8Array(100)))).toBe("module_not_elf");
    expect(code(() => readModinfo(new TextEncoder().encode("#!/bin/sh\n".repeat(20))))).toBe("module_not_elf");
    expect(code(() => readModinfo(elfModule({ modinfo: ["depends=a"], oversizeModinfo: true })))).toBe("module_bad_elf");
    const cut = elfModule({ modinfo: ["depends=a"] });
    expect(code(() => readModinfo(cut.subarray(0, cut.length - 100)))).toBe("module_bad_elf");
    const badEntSize = elfModule({ modinfo: ["depends=a"] });
    new DataView(badEntSize.buffer).setUint16(58, 40, true);
    expect(code(() => readModinfo(badEntSize))).toBe("module_bad_elf");
    const badIdx = elfModule({ modinfo: ["depends=a"] });
    new DataView(badIdx.buffer).setUint16(62, 99, true);
    expect(code(() => readModinfo(badIdx))).toBe("module_bad_elf");
  });
});

const files = (m: Record<string, Uint8Array>): ModuleFile[] => Object.entries(m).map(([path, data]) => ({ path, data }));

describe("depmod", () => {
  const TREE = {
    "kernel/net/core/failover.ko": mod(["depends=", "alias=failover-alias"]),
    "kernel/drivers/net/net_failover.ko": mod(["depends=failover"]),
    "kernel/drivers/net/virtio_net.ko": mod(["depends=net_failover,failover", "alias=virtio:d00000001v*", "alias=virtio:d00000001v00001AF4", "softdep=pre: x"]),
    "kernel/drivers/usb/storage/usb-storage.ko": mod(["depends=scsi_mod", "alias=usb:v*p*d*dc*dsc*dp*ic08isc06ip50in*"]),
    "kernel/drivers/scsi/scsi_mod.ko": mod(["depends="]),
  };

  it("the dependencies of each module are everything it needs, the nearest first and the deepest last; a module that needs nothing has an empty list", async () => {
    const r = await depmod(files(TREE));
    expect(r.tree.deps.get("kernel/drivers/net/virtio_net.ko")).toEqual(["kernel/drivers/net/net_failover.ko", "kernel/net/core/failover.ko"]);
    expect(r.tree.deps.get("kernel/drivers/net/net_failover.ko")).toEqual(["kernel/net/core/failover.ko"]);
    expect(r.tree.deps.get("kernel/net/core/failover.ko")).toEqual([]);
    expect(r.tree.deps.get("kernel/drivers/usb/storage/usb-storage.ko")).toEqual(["kernel/drivers/scsi/scsi_mod.ko"]); // a name written usb_storage by modinfo, a file written usb-storage
    expect(r.tree.byName.get("usb_storage")).toBe("kernel/drivers/usb/storage/usb-storage.ko");
    expect(r.notes).toEqual([]);
  });

  it("the same data structure parseModules gives for the text it writes: dep and alias round trip, and loadOrder walks it", async () => {
    const r = await depmod(files(TREE));
    expect(r.dep.split("\n")[0]).toBe("kernel/drivers/net/net_failover.ko: kernel/net/core/failover.ko"); // sorted by path
    expect(r.alias).toContain("alias virtio:d00000001v* virtio_net\n");
    expect(r.alias).toContain("alias usb:v*p*d*dc*dsc*dp*ic08isc06ip50in* usb_storage\n");
    expect(r.softdep).toContain("softdep virtio_net pre: x");
    const back = parseModules({ dep: r.dep, alias: r.alias });
    expect(back.deps).toEqual(r.tree.deps);
    expect(back.byName).toEqual(r.tree.byName);
    expect(back.aliases).toEqual(r.tree.aliases);
    expect(loadOrder(r.tree, r.tree.byName.get("virtio_net")!)).toEqual(["kernel/net/core/failover.ko", "kernel/drivers/net/net_failover.ko", "kernel/drivers/net/virtio_net.ko"]);
  });

  it("an alias with spaces in it (a few sound cards write one) is kept as written, round trips through the text, and is left out of the init script's patterns in words", async () => {
    const r = await depmod(files({ "kernel/sound/card.ko": mod(["depends=", "alias=platform: mt8365_mt6357", "alias=card-one"]) }));
    expect(r.tree.aliases).toEqual([["platform: mt8365_mt6357", "card"], ["card-one", "card"]]);
    expect(r.alias).toContain("alias platform: mt8365_mt6357 card\n");
    expect(parseModules({ dep: r.dep, alias: r.alias }).aliases).toEqual(r.tree.aliases);
    const src: ModuleSource = { release: "6.1", files: ["kernel/sound/card.ko"], read: async () => mod(["depends=", "alias=platform: mt8365_mt6357", "alias=card-one"]) };
    const p = await planModules(src, { autoload: ["card"] });
    expect(p.script.autoload).toEqual([{ name: "card", patterns: ["card-one"] }]);
    expect(p.notes.join("\n")).toContain("module card: 1 alias patterns have characters this version does not carry");
  });

  it("the order the files come in changes nothing; an async source is read one file at a time", async () => {
    const forward = await depmod(files(TREE));
    const backward = await depmod(files(TREE).reverse());
    expect(backward.dep).toBe(forward.dep);
    expect(backward.alias).toBe(forward.alias);
    let open = 0, most = 0;
    async function* slow(): AsyncGenerator<ModuleFile> {
      for (const f of files(TREE)) { open++; most = Math.max(most, open); await Promise.resolve(); yield f; open--; }
    }
    expect((await depmod(slow())).dep).toBe(forward.dep);
    expect(most).toBe(1);
  });

  it("a diamond lists each module once and a deeper dependency after the nearer ones; a cycle and a module that names itself do not loop", async () => {
    const r = await depmod(files({
      "a.ko": mod(["depends=b,c"]), "b.ko": mod(["depends=d"]), "c.ko": mod(["depends=d"]), "d.ko": mod(["depends="]),
      "x.ko": mod(["depends=y"]), "y.ko": mod(["depends=x"]), "s.ko": mod(["depends=s"]),
    }));
    const a = r.tree.deps.get("a.ko")!;
    expect([...a].sort()).toEqual(["b.ko", "c.ko", "d.ko"]);
    expect(a.indexOf("d.ko")).toBe(a.length - 1); // read back to front, d loads first
    expect(r.tree.deps.get("x.ko")).toEqual(["y.ko"]);
    expect(r.tree.deps.get("y.ko")).toEqual(["x.ko"]);
    expect(r.tree.deps.get("s.ko")).toEqual([]);
  });

  it("says what is odd and carries on: a dependency that is nowhere, one that is built in (not said), two files of one name, a name that differs from the file, a module with no .modinfo", async () => {
    const r = await depmod(files({
      "kernel/a.ko": mod(["depends=ghost,builtin_one"]),
      "kernel/b/dup.ko": mod(["depends="]), "kernel/c/dup.ko": mod(["depends="]),
      "kernel/n.ko": mod(["name=other_name"]),
      "kernel/bare.ko": elfModule({ noModinfo: true }),
    }), { builtin: "kernel/drivers/builtin-one.ko\n" });
    const text = r.notes.join("\n");
    expect(text).toContain("name the module ghost as a dependency");
    expect(text).not.toContain("builtin_one");
    expect(text).toContain("two files are the module dup: kernel/b/dup.ko and kernel/c/dup.ko");
    expect(text).toContain("says its name is other_name");
    expect(text).toContain("kernel/bare.ko has no .modinfo");
    expect(r.tree.deps.get("kernel/a.ko")).toEqual([]);
    expect(r.tree.builtin.has("builtin_one")).toBe(true);
  });

  it("refuses an empty list, a path given twice, and a file that is not a module (naming it)", async () => {
    await expect(depmod([])).rejects.toThrow(/no module files/);
    await expect(depmod([{ path: "a.ko", data: mod([]) }, { path: "a.ko", data: mod([]) }])).rejects.toThrow(/listed twice/);
    await expect(depmod([{ path: "kernel/bad.ko", data: new Uint8Array(200) }])).rejects.toThrow(/module kernel\/bad\.ko is not an ELF/);
    await expect(depmod([{ path: "kernel/be.ko", data: elfModule({ dataEncoding: 2 }) }])).rejects.toThrow(/module kernel\/be\.ko is a big-endian/);
  });
});

describe("planModules with no modules.dep: the TypeScript depmod works the graph out", () => {
  const MODS: Record<string, Uint8Array> = {
    "kernel/net/core/failover.ko": mod(["depends="]),
    "kernel/drivers/net/net_failover.ko": mod(["depends=failover"]),
    "kernel/drivers/net/virtio_net.ko": mod(["depends=net_failover,failover", "alias=virtio:d00000001v00001AF4"]),
    "kernel/drivers/net/ethernet/intel/e1000/e1000.ko": mod(["depends=", "alias=pci:v00008086d0000100Esv*sd*bc*sc*i*"]),
    "kernel/fs/jbd2/jbd2.ko": mod(["depends="]),
  };
  const src = (compress: "none" | "xz" | "gz", over: Partial<ModuleSource> = {}): ModuleSource & { reads: string[] } => {
    const reads: string[] = [];
    const suffix = compress === "none" ? "" : "." + compress;
    const paths = Object.keys(MODS).map((p) => p + suffix);
    return {
      release: "6.12.117+deb13-amd64",
      files: paths,
      builtin: "kernel/drivers/virtio/virtio_pci.ko\n",
      reads,
      async read(path) {
        reads.push(path);
        const raw = MODS[path.replace(/\.(xz|gz)$/, "")]!;
        return compress === "xz" ? xz(raw) : compress === "gz" ? new Uint8Array(gzipSync(raw)) : raw;
      },
      ...over,
    };
  };

  it("gives the plan a prepared modules.dep gives: the same load chain, the same autoload patterns, the same index files in the initramfs", async () => {
    const prepared: ModuleSource = {
      ...src("none"),
      dep: "kernel/net/core/failover.ko:\nkernel/drivers/net/net_failover.ko: kernel/net/core/failover.ko\nkernel/drivers/net/virtio_net.ko: kernel/drivers/net/net_failover.ko kernel/net/core/failover.ko\nkernel/drivers/net/ethernet/intel/e1000/e1000.ko:\nkernel/fs/jbd2/jbd2.ko:\n",
      alias: "alias pci:v00008086d0000100Esv*sd*bc*sc*i* e1000\nalias virtio:d00000001v00001AF4 virtio_net\n",
    };
    delete (prepared as { files?: string[] }).files;
    const a = await planModules(prepared, { load: ["virtio_net"], autoload: ["e1000", "virtio_net"] });
    const b = await planModules(src("none"), { load: ["virtio_net"], autoload: ["e1000", "virtio_net"] });
    expect(b.script).toEqual(a.script);
    expect(b.files).toEqual(a.files);
    const text = (p: Awaited<ReturnType<typeof planModules>>, n: string): string => new TextDecoder().decode(p.entries("lib", 0).find((e) => e.path.endsWith("/" + n))!.data as Uint8Array);
    expect(text(b, "modules.dep")).toBe(text(a, "modules.dep"));
    expect(text(b, "modules.alias")).toBe(text(a, "modules.alias"));
    expect(b.notes.join("\n")).toContain("no modules.dep was given: the dependencies and aliases were read from the 5 modules' own .modinfo sections (2 aliases)");
    expect(a.notes.join("\n")).not.toContain("no modules.dep was given");
  });

  itXz("reads .ko.xz and .ko.gz files too (the dependencies come from inside the decompressed module)", async () => {
    for (const compress of ["xz", "gz"] as const) {
      const p = await planModules(src(compress), { load: ["virtio-net"] });
      expect(p.files.map((f) => f.name)).toEqual(["failover", "net_failover", "virtio_net"]);
      expect(p.script.chains).toEqual([["virtio_net", ["kernel/net/core/failover.ko", "kernel/drivers/net/net_failover.ko", "kernel/drivers/net/virtio_net.ko"]]]);
    }
  });

  it("a built-in module is not an error to ask for; a missing one is, and says built-in modules are listed in modules.builtin", async () => {
    const p = await planModules(src("none"), { load: ["virtio_pci"], optionalLoad: ["ext4"] });
    expect(p.notes.join("\n")).toContain("module virtio_pci is built into the kernel");
    await expect(planModules(src("none"), { load: ["ext4"] })).rejects.toThrow(/"ext4" is not in this kernel's modules.dep/);
  });

  it("refuses with neither a modules.dep nor a list of files, and a zstd tree, in words", async () => {
    await expect(planModules(src("none", { files: undefined }), { load: ["e1000"] })).rejects.toThrow(/no modules.dep and no list of module files/);
    await expect(planModules(src("none", { files: [] }), { load: ["e1000"] })).rejects.toThrow(/no modules.dep and no list of module files/);
    await expect(planModules(src("none", { files: ["kernel/a.ko.zst"], read: async () => new Uint8Array(10) }), { load: ["a"] })).rejects.toThrow(/zstd/);
  });
});
