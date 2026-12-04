// The command line tool's --bundle: the kernel, loader, busybox and module directory of a bundle replace --kernel, --loader, --busybox and --modules, after the reader has checked the bundle.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { untarFiles } from "../src/bundle.ts";
import { describe, expect, it } from "./helpers/expect.ts";
import { makeBundle } from "./helpers/bundle.ts";
import { fakeElf, fakePe, tempDir } from "./helpers/fixtures.ts";
import { build, layoutFiles, writeLayoutDir } from "./helpers/images.ts";
import type { TestImage } from "./helpers/images.ts";
import { readCpioRef, readFatRef, readGptRef } from "./helpers/readers.ts";

const REL = "6.12.117+deb13-amd64";
const IMG: TestImage = {
  name: "example/app:1",
  layers: [[{ path: "etc/" }, { path: "etc/passwd", data: "root:x:0:0:root:/root:/bin/sh\n" }, { path: "bin/" }, { path: "bin/app", data: "app", mode: 0o755 }]],
  config: { Entrypoint: ["/bin/app"], Cmd: [] },
};
const cli = new URL("../src/node/cli.ts", import.meta.url).pathname;
const run = (...args: string[]): { status: number | null; stderr: string } => {
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  return { status: r.status, stderr: r.stderr };
};

describe("oci-bootfile --bundle", () => {
  const dir = tempDir("bootfile-test-");
  const image = join(dir, "image");
  writeLayoutDir(image, layoutFiles([IMG]));
  const kernel = fakePe(0x8664, 40_000, 1);
  const { tar } = makeBundle({
    arches: {
      x86_64: {
        kernel, loader: fakePe(0x8664, 20_000, 2), busybox: fakeElf(62, [1], 3000, 4), release: REL,
        modules: { "kernel/net/core/failover.ko": fakeElf(62, [1], 400, 5), "kernel/drivers/net/virtio_net.ko": fakeElf(62, [1], 600, 6) },
        dep: "kernel/net/core/failover.ko:\nkernel/drivers/net/virtio_net.ko: kernel/net/core/failover.ko\n",
        alias: "alias virtio:d00000001v* virtio_net\n",
      },
    },
  });
  const bundle = join(dir, "bundle.tar");
  writeFileSync(bundle, tar);
  const digest = createHash("sha256").update(tar).digest("hex");

  it("makes a disk from the bundle's own parts, and the module tree is in its initramfs", () => {
    const out = join(dir, "disk.img");
    const r = run(image, "--bundle", bundle, "--bundle-sha256", `sha256:${digest}`, "-o", out, "--compression", "none", "--console", "ttyS0");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/^wrote .*disk\.img \(\d+ bytes, x86_64, method loader, init helper\)/);
    const bytes = new Uint8Array(readFileSync(out));
    const e = readGptRef(bytes).entries[0]!;
    const fat = readFatRef(bytes.subarray(e.first * 512, (e.last + 1) * 512));
    expect(fat.files.get("vmlinuz")!.data).toEqual(kernel);
    const names = readCpioRef(fat.files.get("initrd.img")!.data).map((x) => x.name);
    expect(names).toContain(`lib/modules/${REL}/kernel/drivers/net/virtio_net.ko`);
    expect(names).toContain(`lib/modules/${REL}/kernel/net/core/failover.ko`);
    expect(names).toContain(`lib/modules/${REL}/modules.dep`);
    // the bundle's busybox is the init helper
    expect(names).toContain(".bootfile/busybox");
  });

  it("refuses a pin that is not the bundle's, a bundle with a changed byte, and --bundle together with --kernel", () => {
    const out = join(dir, "x.img");
    expect(run(image, "--bundle", bundle, "--bundle-sha256", "0".repeat(64), "-o", out).stderr).toMatch(/^oci-bootfile: .*not the one expected/);
    const flipped = new Uint8Array(tar);
    const k = untarFiles(flipped).get("x86_64/vmlinuz")!;
    k[7] = (k[7]! ^ 1) & 255;
    const bad = join(dir, "bad.tar");
    writeFileSync(bad, flipped);
    const r = run(image, "--bundle", bad, "-o", out);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^oci-bootfile: x86_64\/vmlinuz in the kernel bundle does not match the checksum/);
    expect(run(image, "--bundle", bundle, "--kernel", join(dir, "k"), "-o", out).stderr).toMatch(/do not give --kernel/);
    expect(run(image, "--bundle-sha256", digest, "--kernel", join(dir, "k"), "-o", out).stderr).toMatch(/--bundle-sha256 needs --bundle/);
  });
});
