// The bundle reader (src/bundle.ts): what it accepts, and each way it refuses an archive, in words, with the code a caller can match.
import { createHash } from "node:crypto";
import { describe, expect, it } from "./helpers/expect.ts";
import { BUNDLE_SCHEMA, parseBundleManifest, readBundle, sha256Hex, untarFiles } from "../src/bundle.ts";
import type { BundleManifest } from "../src/bundle.ts";
import { planModules } from "../src/modules.ts";
import { makeBundle } from "./helpers/bundle.ts";
import type { MakeBundleSpec } from "./helpers/bundle.ts";
import { fakeElf, fakePe } from "./helpers/fixtures.ts";
import { buildTar } from "./helpers/tar.ts";

const REL = "6.12.117+deb13-amd64";
const spec = (over: Partial<MakeBundleSpec> = {}): MakeBundleSpec => ({
  arches: {
    x86_64: {
      kernel: fakePe(0x8664, 5000, 1), loader: fakePe(0x8664, 3000, 2), busybox: fakeElf(62, [1], 2500, 3), release: REL,
      modules: { "kernel/net/core/failover.ko": fakeElf(62, [1], 400, 4), "kernel/drivers/net/virtio_net.ko": fakeElf(62, [1], 600, 5) },
      dep: "kernel/net/core/failover.ko:\nkernel/drivers/net/virtio_net.ko: kernel/net/core/failover.ko\n",
      alias: "alias virtio:d00000001v* virtio_net\n",
      builtin: "kernel/drivers/virtio/virtio.ko\n",
    },
  },
  ...over,
});

const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { return `${(e as { code?: string }).code}: ${(e as Error).message}`; }
  return "no refusal";
};

describe("the bundle reader", () => {
  it("reads a bundle: the parts, the module source, the sources and the pin of the whole archive", async () => {
    const { tar, manifest } = makeBundle(spec());
    const digest = await sha256Hex(tar);
    const b = await readBundle(tar, { expectSha256: `sha256:${digest}` });
    expect(b.arches).toEqual(["x86_64"]);
    expect(b.manifest.schema).toBe("oci-bootfile.bundle/1");
    expect(b.manifest.files.length).toBe(manifest.files.length);
    const p = b.parts("x86_64");
    expect(p.kernel).toEqual(fakePe(0x8664, 5000, 1));
    expect(p.release).toBe(REL);
    expect(p.packages.map((x) => x.name).sort()).toEqual(["busybox-static", "linux-image-test", "systemd-boot-efi"]);
    const plan = await planModules(p.modules!, { load: ["virtio_net"] });
    expect(plan.files.map((f) => f.name)).toEqual(["failover", "virtio_net"]);
    expect(b.sources("x86_64")[0]).toMatch(/^x86-64 kernel: linux-image-test 6\.12\.117-1 \(source linux 6\.12\.117-1\), GPL-2\.0-only$/);
    await expect(readBundle(tar, { expectSha256: "0".repeat(64) })).rejects.toThrow(/not the one expected/);
  });

  it("refuses an architecture the bundle does not serve", async () => {
    const b = await readBundle(makeBundle(spec()).tar);
    expect(() => b.parts("aarch64")).toThrow(/no files for arm64/);
  });

  it("refuses a changed byte (bundle_checksum), a wrong size in the manifest (bundle_size) and a pin that is not the archive's (bundle_digest)", async () => {
    const { tar } = makeBundle(spec());
    const flipped = new Uint8Array(tar);
    const k = untarFiles(flipped).get("x86_64/vmlinuz")!;
    k[100] = (k[100]! ^ 1) & 255; // a view into `flipped`: this changes the archive in place
    expect(await code(readBundle(flipped))).toMatch(/^bundle_checksum: x86_64\/vmlinuz .*does not match the checksum.*Nothing was used from it/);
    expect(await code(readBundle(makeBundle(spec({ tamper: (m: BundleManifest) => { m.files[0]!.size += 1; } })).tar))).toMatch(/^bundle_size: /);
    expect(await code(readBundle(tar, { expectSha256: "f".repeat(64) }))).toMatch(/^bundle_digest: /);
  });

  it("refuses a file the manifest does not list (bundle_unlisted_file) and a file it lists that is not there (bundle_missing_file)", async () => {
    expect(await code(readBundle(makeBundle(spec({ extra: { "x86_64/extra.bin": new Uint8Array(10) } })).tar))).toMatch(/^bundle_unlisted_file: .*x86_64\/extra\.bin/);
    expect(await code(readBundle(makeBundle(spec({ omit: ["x86_64/busybox"] })).tar))).toMatch(/^bundle_missing_file: .*x86_64\/busybox/);
  });

  it("refuses a link, a device, an unsafe path, a repeated name, an archive cut short and an archive with no manifest (bundle_archive)", async () => {
    const good = makeBundle(spec());
    const withExtra = (e: Parameters<typeof buildTar>[0][number]): Uint8Array => {
      const files = [...untarFiles(good.tar)].map(([path, data]) => ({ path, data: new Uint8Array(data) }));
      return buildTar([...files, e]);
    };
    expect(await code(readBundle(withExtra({ path: "x86_64/link", type: "symlink", linkpath: "vmlinuz" })))).toMatch(/^bundle_archive: .*not a plain file/);
    expect(await code(readBundle(withExtra({ path: "x86_64/null", type: "char" })))).toMatch(/^bundle_archive: .*not a plain file/);
    expect(await code(readBundle(withExtra({ path: "../escape", data: "x" })))).toMatch(/^bundle_archive: .*unsafe path/);
    expect(await code(readBundle(withExtra({ path: "x86_64/vmlinuz", data: "again" })))).toMatch(/^bundle_archive: .*twice/);
    expect(await code(readBundle(good.tar.subarray(0, 9000)))).toMatch(/^bundle_archive: .*cut short/);
    expect(await code(readBundle(buildTar([{ path: "x86_64/vmlinuz", data: "x" }])))).toMatch(/^bundle_archive: .*no manifest\.json/);
  });

  it("refuses a manifest it does not understand (bundle_manifest): another schema, a file with no source, a path that leaves the archive, a module outside the module directory", async () => {
    const refused = (tamper: (m: BundleManifest) => void): Promise<string> => code(readBundle(makeBundle(spec({ tamper })).tar));
    expect(await refused((m) => { (m as { schema: string }).schema = "cpw.bootfile-bundle/1"; })).toMatch(/^bundle_manifest: .*not oci-bootfile\.bundle\/1.*newer reader/);
    expect(await refused((m) => { delete m.files[0]!.package; })).toMatch(/^bundle_manifest: .*neither a package nor a licence/);
    expect(await refused((m) => { m.files[0]!.path = "../x"; })).toMatch(/^bundle_manifest: .*plain relative path/);
    expect(await refused((m) => { m.files[0]!.role = "firmware" as never; })).toMatch(/^bundle_manifest: .*role/);
    expect(await refused((m) => { m.files.push({ ...m.files[0]!, path: "elsewhere/x.ko", role: "module" }); })).toMatch(/^bundle_manifest: .*outside every architecture's module directory/);
    expect(await refused((m) => { m.files.push({ ...m.files[0]! }); })).toMatch(/^bundle_manifest: .*listed twice/);
    expect(() => parseBundleManifest("not json")).toThrow(/not JSON/);
    expect(() => parseBundleManifest(JSON.stringify({ schema: BUNDLE_SCHEMA }))).toThrow(/short text/);
  });

  it("a licence file needs no package", async () => {
    const text = new TextEncoder().encode("where each source can be had\n");
    const withLicence = (sha: string): Uint8Array => makeBundle(spec({
      tamper: (m) => { m.files.push({ path: "licences/SOURCES.txt", size: text.length, sha256: sha, role: "licence" }); },
      extra: { "licences/SOURCES.txt": text },
    })).tar;
    const b = await readBundle(withLicence(createHash("sha256").update(text).digest("hex")));
    expect(b.manifest.files.find((f) => f.role === "licence")!.package).toBeUndefined();
    // and it is checked like every other file
    expect(await code(readBundle(withLicence("0".repeat(64))))).toMatch(/^bundle_checksum: licences\/SOURCES\.txt/);
  });
});
