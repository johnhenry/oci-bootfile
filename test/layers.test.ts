import { describe, expect, it } from "./helpers/expect.ts";
import { flattenLayers } from "../src/node/layers.ts";
import type { CpioEntry } from "../src/cpio.ts";
import { collect, imageFs, layer, pattern } from "./helpers/fixtures.ts";

async function bytesOf(e: CpioEntry): Promise<string> {
  if (e.data === undefined) return "";
  if (e.data instanceof Uint8Array) return new TextDecoder().decode(e.data);
  const parts: Uint8Array[] = [];
  for await (const c of e.data.chunks()) parts.push(c);
  return new TextDecoder().decode(await collect(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } })));
}

const names = (files: CpioEntry[]): string[] => files.map((f) => f.path);

describe("layers: image-spec layer semantics", () => {
  it("a later layer's entry replaces the lower one (content, mode, owner)", async () => {
    const { files, close } = await imageFs([
      layer([{ path: "f", data: "one", mode: 0o600, uid: 1 }]),
      layer([{ path: "f", data: "two", mode: 0o644, uid: 2 }]),
    ]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ kind: "file", mode: 0o644, uid: 2 });
    expect(await bytesOf(files[0]!)).toBe("two");
    await close();
  });

  it("a whiteout removes a lower file or a whole lower directory, and not what the same layer adds", async () => {
    const { files, close } = await imageFs([
      layer([{ path: "a/" }, { path: "a/x", data: "x" }, { path: "a/y/" }, { path: "a/y/z", data: "z" }, { path: "keep", data: "k" }, { path: "b", data: "b" }]),
      layer([{ path: "a/.wh.x" }, { path: ".wh.b" }, { path: ".wh.a" }, { path: "a/", mode: 0o700 }, { path: "a/new", data: "n" }]),
    ]);
    // ".wh.a" removes the lower a and everything in it; this layer's own a and a/new are kept (a whiteout acts on lower layers only)
    expect(names(files)).toEqual(["a", "a/new", "keep"]);
    expect(files[0]).toMatchObject({ kind: "dir", mode: 0o700 });
    await close();
  });

  it("an opaque marker hides what the lower layers have in that directory, wherever it comes in the layer, and keeps the directory", async () => {
    const { files, close } = await imageFs([
      layer([{ path: "d/" }, { path: "d/old", data: "o" }, { path: "d/sub/" }, { path: "d/sub/deep", data: "d" }, { path: "e/" }, { path: "e/stay", data: "s" }]),
      layer([{ path: "d/new", data: "n" }, { path: "d/.wh..wh..opq" }]),
    ]);
    expect(names(files)).toEqual(["d", "d/new", "e", "e/stay"]);
    await close();
  });

  it("an opaque marker at the root hides everything below it", async () => {
    const { files, close } = await imageFs([layer([{ path: "a", data: "a" }, { path: "b/" }]), layer([{ path: ".wh..wh..opq" }, { path: "c", data: "c" }])]);
    expect(names(files)).toEqual(["c"]);
    await close();
  });

  it("a file replacing a directory removes what was in it; a directory replacing a file is a directory; a directory over a directory keeps the children", async () => {
    const { files, close } = await imageFs([
      layer([{ path: "d/" }, { path: "d/in", data: "i" }, { path: "f", data: "f" }, { path: "k/" }, { path: "k/in", data: "i" }]),
      layer([{ path: "d", data: "now a file" }, { path: "f/" }, { path: "f/child", data: "c" }, { path: "k/", mode: 0o700 }]),
    ]);
    expect(files.map((f) => [f.path, f.kind])).toEqual([["d", "file"], ["f", "dir"], ["f/child", "file"], ["k", "dir"], ["k/in", "file"]]);
    expect(files[3]).toMatchObject({ mode: 0o700 });
    await close();
  });

  it("hard links: names share one file, across layers; the first name in order holds the data; a link whose target was removed stays a file; a missing target is refused", async () => {
    const big = pattern(100_000, 3);
    const { files, close } = await imageFs([
      layer([{ path: "bin/" }, { path: "bin/busybox", data: big, mode: 0o755 }, { path: "bin/sh", type: "hardlink", linkpath: "bin/busybox" }]),
      layer([{ path: "bin/ls", type: "hardlink", linkpath: "bin/sh" }]),
    ]);
    expect(files.map((f) => [f.path, f.kind, f.target])).toEqual([["bin", "dir", undefined], ["bin/busybox", "file", undefined], ["bin/ls", "hardlink", "bin/busybox"], ["bin/sh", "hardlink", "bin/busybox"]]);
    expect(files[1]!.mode).toBe(0o755);
    await close();

    const one = await imageFs([
      layer([{ path: "a", data: "shared" }, { path: "b", type: "hardlink", linkpath: "a" }]),
      layer([{ path: ".wh.a" }]),
    ]);
    expect(one.files.map((f) => [f.path, f.kind])).toEqual([["b", "file"]]);
    expect(await bytesOf(one.files[0]!)).toBe("shared");
    await one.close();

    await expect(imageFs([layer([{ path: "x", type: "hardlink", linkpath: "nowhere" }])])).rejects.toThrow(/hard link "x" to "nowhere"/);
    await expect(imageFs([layer([{ path: "d/" }, { path: "x", type: "hardlink", linkpath: "d" }])])).rejects.toThrow(/not a regular file/);
  });

  it("a file's data is read again on every call, byte for byte, from a gzip layer and from a plain one", async () => {
    const data = pattern(300_000, 9);
    for (const compress of [true, false]) {
      const { files, close } = await imageFs([layer([{ path: "pad", data: "x".repeat(700) }, { path: "big", data }], compress)]);
      const big = files.find((f) => f.path === "big")!;
      for (let i = 0; i < 2; i++) {
        const got = new Uint8Array(await new Response(new ReadableStream({ async start(c) { for await (const x of (big.data as { chunks(): AsyncIterable<Uint8Array> }).chunks()) c.enqueue(x); c.close(); } })).arrayBuffer());
        expect(Buffer.compare(got, data)).toBe(0);
      }
      await close();
    }
  });

  it("paths are cleaned (./ and leading slashes, trailing slashes); parents the layers do not list are made", async () => {
    const { files, close } = await imageFs([layer([{ path: "./a/b/c", data: "c" }, { path: "/abs/f", data: "f" }])]);
    expect(files.map((f) => [f.path, f.kind])).toEqual([["a", "dir"], ["a/b", "dir"], ["a/b/c", "file"], ["abs", "dir"], ["abs/f", "file"]]);
    await close();
  });

  it("a layer that is not valid gzip or tar is refused in words", async () => {
    await expect(imageFs([{ bytes: new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3]) }])).rejects.toThrow(/could not be decompressed/);
    await expect(imageFs([{ bytes: new Uint8Array(1024).fill(7) }])).rejects.toThrow(/checksum|octal/);
  });

  it("flattenLayers with no layers gives an empty walk", async () => {
    const f = await flattenLayers([]);
    expect(f.files).toEqual([]);
    await f.close();
  });
});
