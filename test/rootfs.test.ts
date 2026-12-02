import { describe, expect, it } from "./helpers/expect.ts";
import { cpioChunks, planCpio } from "../src/cpio.ts";
import { BootfileError } from "../src/errors.ts";
import { collectRootfs } from "../src/rootfs.ts";
import type { FileEntry, FileWalk } from "../src/rootfs.ts";
import { collect, imageFs, layer, pattern } from "./helpers/fixtures.ts";
import { readCpioRef } from "./helpers/readers.ts";

const big = pattern(2_500_000, 11);

async function archive(fs: FileWalk): Promise<{ members: ReturnType<typeof readCpioRef>; names: string[] }> {
  const tree = await collectRootfs(fs);
  const plan = planCpio(tree.sorted());
  const a = await collect(new ReadableStream({ async start(c) { for await (const x of cpioChunks(plan)) c.enqueue(x); c.close(); } }));
  const members = readCpioRef(a);
  return { members, names: members.map((m) => m.name) };
}

describe("flattening an image's layers into cpio entries (layers.ts, then rootfs.ts)", () => {
  const base = layer([
    { path: "etc/", type: "dir", mode: 0o755 },
    { path: "etc/passwd", type: "file", data: "root:x:0:0:root:/root:/bin/sh\nold:x:1:1::/:/bin/false\n", mode: 0o644 },
    { path: "etc/shadow", type: "file", data: "secret", mode: 0o600, uid: 0, gid: 42 },
    { path: "bin/", type: "dir" },
    { path: "bin/busybox", type: "file", data: big, mode: 0o755 },
    { path: "bin/sh", type: "hardlink", linkpath: "bin/busybox" },
    { path: "bin/ash", type: "hardlink", linkpath: "bin/busybox" },
    { path: "gone", type: "file", data: "removed by the next layer" },
    { path: "data/", type: "dir", mode: 0o700, uid: 5, gid: 6 },
    { path: "data/keep", type: "file", data: "k" },
    { path: "data/other", type: "file", data: "o" },
    { path: "opq/", type: "dir" },
    { path: "opq/a", type: "file", data: "a" },
    { path: "opq/b", type: "file", data: "b" },
    { path: "priv/", type: "dir", mode: 0o700, uid: 5, gid: 6 },
    { path: "priv/f", type: "file", data: "p" },
    { path: "empty", type: "file", data: "" },
    { path: "lnk", type: "symlink", linkpath: "etc/passwd" },
    { path: "sub/deep/er/file", type: "file", data: "d", mtime: 1_700_000_000 },
  ]);
  const top = layer([
    { path: ".wh.gone", type: "file" },
    { path: "data/.wh.keep", type: "file" },
    { path: "opq/.wh..wh..opq", type: "file" },
    { path: "opq/c", type: "file", data: "c" },
    { path: "etc/passwd", type: "file", data: "root:x:0:0:root:/root:/bin/sh\n", mode: 0o644 },
    { path: "etc/hosts", type: "file", data: "127.0.0.1 localhost\n" },
  ]);

  it("applies whiteouts and opaque directories in order, and keeps what a later layer replaced", async () => {
    const { fs, close } = await imageFs([base, top]);
    const { members, names } = await archive(fs);
    expect(names).not.toContain("gone"); // a whiteout
    expect(names).not.toContain("data/keep"); // a whiteout inside a directory
    expect(names).toContain("data/other");
    expect(names.filter((n) => n.startsWith("opq/"))).toEqual(["opq/c"]); // an opaque directory hides what is below it
    expect(names).toContain("opq");
    const pw = members.find((m) => m.name === "etc/passwd")!;
    expect(new TextDecoder().decode(pw.data)).toBe("root:x:0:0:root:/root:/bin/sh\n"); // the upper layer's file
    expect(names).toContain("etc/hosts");
    expect(names).toContain("etc/shadow");
    expect(names.some((n) => n.includes(".wh."))).toBe(false); // no whiteout marker is left in the archive
    await close();
  });

  it("directories come before their contents, in a stable order; modes, owners, times, links and empty files are kept", async () => {
    const { fs, close } = await imageFs([base, top]);
    const { members, names } = await archive(fs);
    expect(names).toEqual([...names].sort()); // sorted by path: a directory is always before what is in it
    const by = Object.fromEntries(members.map((m) => [m.name, m]));
    expect([by["priv"]!.mode, by["priv"]!.uid, by["priv"]!.gid]).toEqual([0o040700, 5, 6]);
    expect([by["etc/shadow"]!.mode, by["etc/shadow"]!.gid]).toEqual([0o100600, 42]);
    expect(by["sub/deep/er/file"]!.mtime).toBe(1_700_000_000);
    expect(by["sub/deep"]!.mode & 0o170000).toBe(0o040000); // the directories a layer implies are made
    expect(by["lnk"]!.mode).toBe(0o120777);
    expect(new TextDecoder().decode(by["lnk"]!.data)).toBe("etc/passwd");
    expect(by["empty"]!.size).toBe(0);
    await close();
  });

  it("hard links: one inode, the data of the 2.5 MB file stored once (with the last name), read back byte for byte through the layer store's reads", async () => {
    const { fs, close } = await imageFs([base, top]);
    const { members } = await archive(fs);
    const trio = members.filter((m) => m.name.startsWith("bin/") && m.name !== "bin");
    expect(trio.map((m) => m.name)).toEqual(["bin/ash", "bin/busybox", "bin/sh"]);
    expect(new Set(trio.map((m) => m.ino)).size).toBe(1);
    expect(trio.map((m) => m.nlink)).toEqual([3, 3, 3]);
    expect(trio.map((m) => m.size)).toEqual([0, 0, big.length]);
    expect(Buffer.compare(trio[2]!.data, big)).toBe(0);
    await close();
  });

  it("looks into the tree through symbolic links and reads text files (how the user and the program are found)", async () => {
    const l = layer([
      { path: "etc/", type: "dir" },
      { path: "etc/passwd", type: "file", data: "root:x:0:0\n" },
      { path: "usr/", type: "dir" },
      { path: "usr/bin/", type: "dir" },
      { path: "usr/bin/tool", type: "file", data: "t" },
      { path: "bin", type: "symlink", linkpath: "usr/bin" },
      { path: "etc/pw", type: "symlink", linkpath: "/etc/passwd" },
      { path: "loop", type: "symlink", linkpath: "loop" },
      { path: "up", type: "symlink", linkpath: "../../usr/bin/tool" },
    ]);
    const { fs, close } = await imageFs([l]);
    const tree = await collectRootfs(fs);
    expect(tree.lookup("/bin/tool")?.kind).toBe("file"); // through a symlink to a directory
    expect(tree.lookup("/etc/pw")?.path).toBe("etc/passwd");
    expect(tree.lookup("/up")?.path).toBe("usr/bin/tool"); // ".." above the root stays at the root
    expect(tree.lookup("/loop")).toBeUndefined(); // a loop ends instead of hanging
    expect(tree.lookup("/nope")).toBeUndefined();
    expect(await tree.readText("/etc/pw")).toBe("root:x:0:0\n");
    expect(await tree.readText("/usr")).toBeUndefined();
    await close();
  });

  it("adds files to the tree only where the path is free and every parent is a directory", async () => {
    const l = layer([{ path: "dev", type: "file", data: "i am a file" }, { path: "etc/", type: "dir" }, { path: "etc/x", type: "file", data: "x" }]);
    const { fs, close } = await imageFs([l]);
    const tree = await collectRootfs(fs);
    const f = (path: string) => ({ path, kind: "file" as const, mode: 0o644, uid: 0, gid: 0, mtime: 7, data: new Uint8Array(1) });
    expect(tree.addIfAbsent(f("dev/console"), 7)).toBe(false); // /dev is a file in this image
    expect(tree.addIfAbsent(f("etc/x"), 7)).toBe(false); // taken
    expect(tree.addIfAbsent(f("new/dir/file"), 7)).toBe(true); // parents made
    expect(tree.entries.get("new")).toMatchObject({ kind: "dir", mode: 0o755, mtime: 7 });
    expect(tree.entries.get("new/dir")?.kind).toBe("dir");
    expect(tree.sorted().map((e) => e.path)).toEqual(["dev", "etc", "etc/x", "new", "new/dir", "new/dir/file"]);
    await close();
  });

  it("device nodes and named pipes in a layer are carried; a layer that goes through a symbolic link or up out of the root is refused", async () => {
    const dev = layer([{ path: "dev/", type: "dir" }, { path: "dev/sda", type: "block", devmajor: 8, devminor: 0 }, { path: "dev/tty0", type: "char", devmajor: 4, devminor: 0 }, { path: "run/fifo", type: "fifo" }]);
    const { fs, close } = await imageFs([dev]);
    const { members } = await archive(fs);
    const by = Object.fromEntries(members.map((m) => [m.name, m]));
    expect([by["dev/sda"]!.mode, by["dev/sda"]!.rmajor, by["dev/sda"]!.rminor]).toEqual([0o060644, 8, 0]);
    expect([by["dev/tty0"]!.mode, by["dev/tty0"]!.rmajor]).toEqual([0o020644, 4]);
    expect(by["run/fifo"]!.mode & 0o170000).toBe(0o010000);
    await close();
    const evil = layer([{ path: "esc", type: "symlink", linkpath: "/c/victim" }, { path: "esc/.wh.victim", type: "file" }]);
    await expect(imageFs([evil])).rejects.toThrow(/under "esc", which is a symbolic link/);
    const up = layer([{ path: "a/../../x", type: "file", data: "x" }]);
    await expect(imageFs([up])).rejects.toThrow(/goes up out of the root/);
  });
});

describe("walks", () => {
  const f = (path: string, extra: Partial<FileEntry> = {}): FileEntry => ({ path, kind: "file", mode: 0o644, uid: 0, gid: 0, mtime: 5, data: new Uint8Array(1), ...extra });

  it("a walk in any order, or an async one, gives the same sorted list; implied directories are made", async () => {
    const list = [f("b/c/d"), f("a"), { path: "b", kind: "dir" as const, mode: 0o700, uid: 1, gid: 2, mtime: 9 }];
    const t1 = await collectRootfs(list);
    const t2 = await collectRootfs((async function* () { for (const e of [...list].reverse()) yield e; })());
    expect(t1.sorted().map((e) => e.path)).toEqual(["a", "b", "b/c", "b/c/d"]);
    expect(t2.sorted().map((e) => e.path)).toEqual(["a", "b", "b/c", "b/c/d"]);
    expect(t1.entries.get("b")).toMatchObject({ mode: 0o700, uid: 1, gid: 2 });
    expect(t1.entries.get("b/c")).toMatchObject({ kind: "dir", mode: 0o755, uid: 0 });
  });

  it("hard links are regrouped: the first name in sorted order holds the data, whichever name the walk made the file", async () => {
    const data = new Uint8Array([1, 2, 3]);
    const t = await collectRootfs([f("z", { data }), { ...f("a"), kind: "hardlink", target: "z", data: undefined }, { ...f("m"), kind: "hardlink", target: "a", data: undefined }]);
    const s = t.sorted();
    expect(s.map((e) => [e.path, e.kind, e.target])).toEqual([["a", "file", undefined], ["m", "hardlink", "a"], ["z", "hardlink", "a"]]);
    expect(s[0]!.data).toEqual(data);
    const a = await archive(s);
    expect(a.members.map((m) => [m.name, m.nlink, m.size])).toEqual([["a", 3, 0], ["m", 3, 0], ["z", 3, 3]]);
  });

  it("a hard link to a path that is not a file, a duplicate path and too many entries are refused in words", async () => {
    const t = await collectRootfs([{ path: "d", kind: "dir", mode: 0o755, uid: 0, gid: 0, mtime: 0 }, { ...f("l"), kind: "hardlink", target: "d" }]);
    expect(() => t.sorted()).toThrow(/not a regular file/);
    const t2 = await collectRootfs([{ ...f("l"), kind: "hardlink", target: "missing" }]);
    expect(() => t2.sorted()).toThrow(/not a file of the image/);
    await expect(collectRootfs([f("x"), f("x")])).rejects.toThrow(/twice/);
    await expect(collectRootfs([f("a"), f("b"), f("c")], { maxEntries: 2 })).rejects.toThrow(BootfileError);
  });

  it("a time or owner out of the archive's range is clamped; the mode is cut to its permission bits", async () => {
    const t = await collectRootfs([f("x", { mtime: -5000, uid: 70000, mode: 0o100644 })]);
    expect(t.entries.get("x")).toMatchObject({ mtime: 0, uid: 70000, gid: 0, mode: 0o644 });
  });
});
