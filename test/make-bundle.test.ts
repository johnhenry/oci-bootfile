// scripts/make-bundle.mjs: a staged directory becomes a manifest and a deterministic archive that the reader (src/bundle.ts) accepts; anything it cannot classify stops it.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "./helpers/expect.ts";
import { readBundle, untarFiles } from "../src/bundle.ts";
import { fakeElf, fakePe, tempDir } from "./helpers/fixtures.ts";

const script = new URL("../scripts/make-bundle.mjs", import.meta.url).pathname;
const pinsFile = new URL("../bundle/pins.json", import.meta.url).pathname;
const pins = JSON.parse(readFileSync(pinsFile, "utf8")) as { packages: { amd64: { name: string }[] } };
const REL = "6.12.117+deb13-amd64";
const KERNEL_PKG = pins.packages.amd64.find((p) => p.name.startsWith("linux-image-"))!.name;
const DEEP = "kernel/drivers/net/ethernet/some/very/long/directory/name/that/goes/past/the/hundred/byte/limit/of/a/plain/ustar/name/field/x.ko";

function stage(extra: Record<string, string | Uint8Array> = {}): string {
  const dir = tempDir("bootfile-test-");
  const put = (rel: string, data: string | Uint8Array): void => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), data);
  };
  const m = `x86_64/modules/${REL}`;
  put("x86_64/vmlinuz", fakePe(0x8664, 6000, 1));
  put("x86_64/systemd-boot.efi", fakePe(0x8664, 3000, 2));
  put("x86_64/busybox", fakeElf(62, [1], 2500, 3));
  put(`${m}/kernel/net/core/failover.ko`, fakeElf(62, [1], 400, 4));
  put(`${m}/kernel/drivers/net/virtio_net.ko`, fakeElf(62, [1], 600, 5));
  put(`${m}/${DEEP}`, fakeElf(62, [1], 300, 6));
  put(`${m}/modules.dep`, "kernel/net/core/failover.ko:\nkernel/drivers/net/virtio_net.ko: kernel/net/core/failover.ko\n");
  put(`${m}/modules.alias`, "alias virtio:d00000001v* virtio_net\n");
  put(`${m}/modules.builtin`, "kernel/drivers/virtio/virtio.ko\n");
  put(`licences/${KERNEL_PKG}.copyright`, "Files: *\nLicense: GPL-2\n");
  put("licences/SOURCES.txt", "sources\n");
  for (const [k, v] of Object.entries(extra)) put(k, v);
  return dir;
}

function make(dir: string, out: string, version = "2026.12.1", arch = "x86_64"): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [script, "--arch", arch, "--stage", dir, "--pins", pinsFile, "--version", version, "--out", out], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", GITHUB_REPOSITORY: "johnhenry/oci-bootfile", GITHUB_SHA: "a".repeat(40) },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("scripts/make-bundle.mjs", () => {
  it("makes an archive the reader accepts: the manifest first, every file listed with its package and role, the pins' packages with their origin and sha256", async () => {
    const dir = stage();
    const out = join(tempDir("bootfile-test-"), "bundle.tar");
    const r = make(dir, out);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/bundle\.tar: 11 files, \d+ bytes, sha256 [0-9a-f]{64}/);
    const tar = new Uint8Array(readFileSync(out));
    expect([...untarFiles(tar).keys()][0]).toBe("manifest.json");
    const b = await readBundle(tar);
    const m = b.manifest;
    expect(m.version).toBe("2026.12.1");
    expect(m.createdAt).toBe("2026-11-25T00:00:00Z"); // the pins' snapshot, so a rebuild is the same bytes
    expect(m.publisher).toEqual({ repository: "johnhenry/oci-bootfile", revision: "a".repeat(40) });
    expect(m.packages.map((p) => p.name)).toEqual(pins.packages.amd64.map((p) => p.name));
    expect(m.packages[0]!.origin).toMatch(/^https:\/\/snapshot\.debian\.org\/archive\/debian\/20261125T000000Z\/pool\/main\/l\/linux\/linux-image-6\.12\.117\+deb13-amd64-unsigned_6\.12\.117-1_amd64\.deb$/);
    expect(m.packages[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(m.arches.x86_64!.modules).toEqual({ release: REL, dir: `x86_64/modules/${REL}`, dep: `x86_64/modules/${REL}/modules.dep`, alias: `x86_64/modules/${REL}/modules.alias`, builtin: `x86_64/modules/${REL}/modules.builtin` });
    const role = (p: string): string | undefined => m.files.find((f) => f.path === p)?.role;
    expect(role("x86_64/vmlinuz")).toBe("kernel");
    expect(role("x86_64/systemd-boot.efi")).toBe("loader");
    expect(role(`x86_64/modules/${REL}/${DEEP}`)).toBe("module"); // a name over 100 bytes, written with a ustar prefix, read back
    expect(m.files.find((f) => f.path === `licences/${KERNEL_PKG}.copyright`)!.package).toBe(KERNEL_PKG);
    expect(m.files.find((f) => f.path === "x86_64/busybox")!.package).toBe("busybox-static");
    const p = b.parts("x86_64");
    expect(p.kernel).toEqual(fakePe(0x8664, 6000, 1));
    expect(p.modules!.files!.length).toBe(3);
  });

  it("is deterministic: the same stage, version and environment give the same bytes", () => {
    const dir = stage();
    const where = tempDir("bootfile-test-");
    expect(make(dir, join(where, "a.tar")).status).toBe(0);
    expect(make(dir, join(where, "b.tar")).status).toBe(0);
    expect(readFileSync(join(where, "a.tar")).equals(readFileSync(join(where, "b.tar")))).toBe(true);
    expect(make(dir, join(where, "c.tar"), "2026.12.2").status).toBe(0);
    expect(readFileSync(join(where, "a.tar")).equals(readFileSync(join(where, "c.tar")))).toBe(false);
  });

  it("stops on a file it cannot classify, a link, a missing part, a licence of a package pins.json does not list, and a version or architecture that is not one", () => {
    const where = tempDir("bootfile-test-");
    const out = join(where, "x.tar");
    const stray = make(stage({ "x86_64/notes.txt": "hello" }), out);
    expect(stray.status).toBe(1);
    expect(stray.stderr).toMatch(/x86_64\/notes\.txt, which is not a file of a bundle/);
    const linked = stage();
    symlinkSync("vmlinuz", join(linked, "x86_64/link"));
    expect(make(linked, out).stderr).toMatch(/symbolic link/);
    expect(make(stage({ "licences/not-a-package.copyright": "x" }), out).stderr).toMatch(/names a package that pins\.json does not list/);
    const bare = tempDir("bootfile-test-");
    mkdirSync(join(bare, `x86_64/modules/${REL}/kernel`), { recursive: true });
    expect(make(bare, out).stderr).toMatch(/no x86_64\/vmlinuz/);
    expect(make(stage(), out, "bad version").stderr).toMatch(/--version/);
    expect(make(stage(), out, "1", "riscv").stderr).toMatch(/--arch must be/);
  });
});
