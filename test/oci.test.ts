import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBootDisk } from "../src/bootfile.ts";
import { readImage } from "../src/node/oci.ts";
import { describe, expect, it } from "./helpers/expect.ts";
import { collect, fakeElf, fakePe, pattern, tempDir } from "./helpers/fixtures.ts";
import { archiveOf, build, dockerSaveFiles, layoutFiles, writeLayoutDir } from "./helpers/images.ts";
import type { TestImage } from "./helpers/images.ts";
import { readCpioRef, readFatRef, readGptRef } from "./helpers/readers.ts";

const big = pattern(70_000, 5);
const IMG: TestImage = {
  name: "example/app:1",
  layers: [
    [{ path: "etc/" }, { path: "etc/passwd", data: "root:x:0:0:root:/root:/bin/sh\n" }, { path: "bin/" }, { path: "bin/app", data: big, mode: 0o755 }, { path: "gone", data: "g" }],
    [{ path: ".wh.gone" }, { path: "etc/motd", data: "hi\n" }, { path: "bin/app2", type: "hardlink", linkpath: "bin/app" }],
  ],
  plain: [1],
  config: { Entrypoint: ["/bin/app"], Cmd: ["--serve"], Env: ["A=1"], WorkingDir: "/srv", User: "root" },
};

const summary = (files: { path: string; kind: string }[]): string[] => files.map((f) => `${f.path}:${f.kind}`);
const EXPECT_FILES = ["bin:dir", "bin/app:file", "bin/app2:hardlink", "etc:dir", "etc/motd:file", "etc/passwd:file"];

async function viaDir(img: TestImage = IMG): Promise<string> {
  const dir = tempDir("bootfile-test-");
  writeLayoutDir(dir, layoutFiles([img]));
  return dir;
}

describe("reading an image", () => {
  it("an OCI image layout directory: manifest, config fields, id, name and the flattened files (gzip and plain layers, a whiteout, a hard link across layers)", async () => {
    const dir = await viaDir();
    const img = await readImage(dir);
    expect(summary(img.files)).toEqual(EXPECT_FILES);
    expect(img.config).toEqual({ entrypoint: ["/bin/app"], cmd: ["--serve"], env: ["A=1"], workingDir: "/srv", user: "root" });
    expect(img.architecture).toBe("amd64");
    expect(img.id).toBe(build(IMG).configDigest);
    expect(img.name).toBe("example/app:1");
    await img.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the volumes an image declares (the keys of Volumes) are read; none and null give none", async () => {
    const withVolumes: TestImage = { ...IMG, config: { ...IMG.config, Volumes: { "/var/lib/data": {}, "/srv/uploads": {} } } };
    const a = await viaDir(withVolumes);
    const img = await readImage(a);
    expect(img.config.volumes).toEqual(["/var/lib/data", "/srv/uploads"]);
    await img.close();
    const b = await viaDir({ ...IMG, config: { ...IMG.config, Volumes: null } });
    const none = await readImage(b);
    expect(none.config.volumes).toBeUndefined();
    await none.close();
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  });

  it("a docker save / podman save archive (manifest.json, <hex>.json, <id>/layer.tar)", async () => {
    const dir = tempDir("bootfile-test-");
    const file = join(dir, "img.tar");
    writeFileSync(file, archiveOf(dockerSaveFiles(IMG)));
    const img = await readImage(file);
    expect(summary(img.files)).toEqual(EXPECT_FILES);
    expect(img.config.entrypoint).toEqual(["/bin/app"]);
    expect(img.name).toBe("example/app:1");
    const app = img.files.find((f) => f.path === "bin/app")!;
    expect(app.kind).toBe("file");
    const d = app.data as { size: number; chunks(): AsyncIterable<Uint8Array> };
    expect(d.size).toBe(big.length);
    const got = await collect(new ReadableStream({ async start(c) { for await (const x of d.chunks()) c.enqueue(x); c.close(); } }));
    expect(Buffer.compare(got, big)).toBe(0);
    await img.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("an archive of an OCI layout (index.json and blobs inside a tar)", async () => {
    const dir = tempDir("bootfile-test-");
    const file = join(dir, "oci.tar");
    writeFileSync(file, archiveOf(layoutFiles([IMG])));
    const img = await readImage(file);
    expect(summary(img.files)).toEqual(EXPECT_FILES);
    expect(img.name).toBe("example/app:1");
    await img.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("an index with several platforms: the architecture picks one, and without it the choice is refused in words", async () => {
    const arm: TestImage = { ...IMG, architecture: "arm64", name: undefined as unknown as string, layers: [[{ path: "arm-only", data: "a" }]], config: { Cmd: ["/arm-only"] } };
    const dir = tempDir("bootfile-test-");
    writeLayoutDir(dir, layoutFiles([IMG, arm], true));
    await expect(readImage(dir)).rejects.toThrow(/say which architecture to use/);
    const a = await readImage(dir, { architecture: "arm64" });
    expect(summary(a.files)).toEqual(["arm-only:file"]);
    expect(a.architecture).toBe("arm64");
    await a.close();
    const b = await readImage(dir, { architecture: "amd64" });
    expect(b.config.entrypoint).toEqual(["/bin/app"]);
    await b.close();
    await expect(readImage(dir, { architecture: "riscv64" })).rejects.toThrow(/say which architecture|no manifest/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("refusals: not an image, a damaged configuration, a missing layer, a zstd layer, a non-linux image, an archive of two images", async () => {
    const empty = tempDir("bootfile-test-");
    await expect(readImage(empty)).rejects.toThrow(/not an OCI image layout/);
    await expect(readImage(join(empty, "nothing"))).rejects.toThrow(/there is no image at/);

    const files = layoutFiles([IMG]);
    const b = build(IMG);
    const cfgPath = "blobs/" + b.configDigest.replace(":", "/");
    files.set(cfgPath, new TextEncoder().encode(JSON.stringify({ architecture: "amd64", os: "linux", config: { Cmd: ["evil"] } })));
    const d1 = tempDir("bootfile-test-");
    writeLayoutDir(d1, files);
    await expect(readImage(d1)).rejects.toThrow(/does not match its digest/);

    const files2 = layoutFiles([IMG]);
    files2.delete("blobs/" + b.layerDigests[0]!.replace(":", "/"));
    const d2 = tempDir("bootfile-test-");
    writeLayoutDir(d2, files2);
    await expect(readImage(d2)).rejects.toThrow(/is not in the image/);

    const d3 = tempDir("bootfile-test-");
    writeLayoutDir(d3, layoutFiles([{ ...IMG, os: "windows" }]));
    await expect(readImage(d3)).rejects.toThrow(/only linux images boot/);

    const z = build(IMG);
    const man = JSON.parse(new TextDecoder().decode(z.manifest));
    man.layers[0].mediaType = "application/vnd.oci.image.layer.v1.tar+zstd";
    const files4 = layoutFiles([IMG]);
    const nb = new TextEncoder().encode(JSON.stringify(man));
    const nd = "sha256:" + createHash("sha256").update(nb).digest("hex");
    files4.set("blobs/sha256/" + nd.slice(7), nb);
    files4.set("index.json", new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: nd, size: nb.length }] })));
    const d4 = tempDir("bootfile-test-");
    writeLayoutDir(d4, files4);
    await expect(readImage(d4)).rejects.toThrow(/zstd/);

    const two = new Map(dockerSaveFiles(IMG));
    two.set("manifest.json", new TextEncoder().encode(JSON.stringify([{ Config: "x", Layers: [] }, { Config: "y", Layers: [] }])));
    const f5 = join(empty, "two.tar");
    writeFileSync(f5, archiveOf(two));
    await expect(readImage(f5)).rejects.toThrow(/holds 2 images/);
    for (const d of [empty, d1, d2, d3, d4]) rmSync(d, { recursive: true, force: true });
  });
});

describe("from an image to a disk", () => {
  it("createBootDisk takes the walk and the config of a read image; the initramfs on the partition holds the image's files and the script runs its command", async () => {
    const dir = await viaDir();
    const img = await readImage(dir);
    const disk = await createBootDisk({
      image: { architecture: img.architecture, config: img.config, id: img.id, name: img.name, files: img.files },
      kernel: fakePe(0x8664, 40_000, 1), loader: fakePe(0x8664, 20_000, 2), busybox: fakeElf(62, [1], 3000, 4), options: { compression: "none" },
    });
    const bytes = await collect(disk.stream());
    const gpt = readGptRef(bytes);
    const e = gpt.entries[0]!;
    const fat = readFatRef(bytes.subarray(e.first * 512, (e.last + 1) * 512));
    const m = readCpioRef(fat.files.get("initrd.img")!.data);
    const by = Object.fromEntries(m.map((x) => [x.name, x]));
    expect(Buffer.compare(by["bin/app2"]!.data, big)).toBe(0); // the hard link group's data sits with its last name
    expect([by["bin/app"]!.nlink, by["bin/app2"]!.nlink]).toEqual([2, 2]);
    expect(by["gone"]).toBeUndefined();
    const script = new TextDecoder().decode(by[".bootfile/init"]!.data);
    expect(script).toContain("'/bin/app' '--serve'");
    expect(script).toContain("'A=1'");
    expect(script).toContain("cd '/srv'");
    expect(disk.plan.notes).toEqual([]);
    await img.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("the command line tool writes the same kind of disk to a file", async () => {
    const dir = await viaDir();
    const work = tempDir("bootfile-test-");
    writeFileSync(join(work, "k"), fakePe(0x8664, 40_000, 1));
    writeFileSync(join(work, "l"), fakePe(0x8664, 20_000, 2));
    writeFileSync(join(work, "b"), fakeElf(62, [1], 3000, 4));
    const cli = new URL("../src/node/cli.ts", import.meta.url).pathname;
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    const r = run(dir, "--kernel", join(work, "k"), "--loader", join(work, "l"), "--busybox", join(work, "b"), "-o", join(work, "disk.img"), "--compression", "none", "--console", "ttyS0", "--command", '["/bin/app","x y"]', "--env", "B=2", "--user", "0", "--workdir", "/w");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/^wrote .*disk\.img \(\d+ bytes, x86_64, method loader, init helper\)/);
    const bytes = new Uint8Array(readFileSync(join(work, "disk.img")));
    const e = readGptRef(bytes).entries[0]!;
    const fat = readFatRef(bytes.subarray(e.first * 512, (e.last + 1) * 512));
    const entry = new TextDecoder().decode(fat.files.get("loader/entries/bootfile.conf")!.data);
    expect(entry).toContain("options console=ttyS0 rdinit=/.bootfile/init");
    const script = new TextDecoder().decode(readCpioRef(fat.files.get("initrd.img")!.data).find((x) => x.name === ".bootfile/init")!.data);
    expect(script).toContain("'/bin/app' 'x y'");
    expect(script).toContain("'A=1' 'B=2'");
    expect(script).toContain("cd '/w'");
    // refusals come out as a sentence and a non-zero status, not a stack
    const bad = run(dir, "--kernel", join(work, "k"), "-o", join(work, "x.img"));
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/^oci-bootfile: loader_missing|^oci-bootfile: no boot loader was supplied/);
    expect(run("--help").stdout).toMatch(/^oci-bootfile: write a bootable UEFI disk image/);
    expect(run().status).toBe(1);
    for (const d of [dir, work]) rmSync(d, { recursive: true, force: true });
  });
});
