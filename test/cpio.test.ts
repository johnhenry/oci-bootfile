import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "./helpers/expect.ts";
import { cpioChunks, cpioStream, planCpio } from "../src/cpio.ts";
import type { CpioEntry } from "../src/cpio.ts";
import { BootfileError } from "../src/errors.ts";
import { collect, pattern, tempDir } from "./helpers/fixtures.ts";
import { readCpioRef } from "./helpers/readers.ts";

const base = { uid: 0, gid: 0, mtime: 1_700_000_000 };
const dir = (path: string, mode = 0o755): CpioEntry => ({ ...base, path, kind: "dir", mode });
const file = (path: string, data: string | Uint8Array, mode = 0o644): CpioEntry => ({ ...base, path, kind: "file", mode, data: typeof data === "string" ? new TextEncoder().encode(data) : data });

async function write(entries: CpioEntry[]): Promise<Uint8Array> {
  return collect(cpioStream(entries));
}

describe("cpio newc writer", () => {
  it("writes every kind of member with the right header fields, 4-byte alignment and the trailer (read back by an independent reader)", async () => {
    const big = pattern(1_000_003, 9); // not a multiple of 4
    const entries: CpioEntry[] = [
      dir("etc"),
      file("etc/passwd", "root:x:0:0:root:/root:/bin/sh\n", 0o640),
      { ...base, path: "etc/owned", kind: "file", mode: 0o4755, uid: 1000, gid: 2000, data: new Uint8Array(0) },
      dir("usr", 0o1777),
      file("usr/big", big),
      { ...base, path: "usr/link", kind: "symlink", mode: 0o777, target: "big" },
      { ...base, path: "dev", kind: "dir", mode: 0o755 },
      { ...base, path: "dev/console", kind: "char", mode: 0o600, major: 5, minor: 1 },
      { ...base, path: "dev/sda", kind: "block", mode: 0o660, major: 8, minor: 0 },
      { ...base, path: "run-fifo", kind: "fifo", mode: 0o600 },
      file("ünï-çode ∂", "x"),
    ];
    const plan = planCpio(entries);
    const a = await write(entries);
    expect(a.length).toBe(plan.size); // the size is computed exactly, before anything is written
    const m = readCpioRef(a);
    expect(m.map((x) => x.name)).toEqual(entries.map((e) => e.path));
    const by = Object.fromEntries(m.map((x) => [x.name, x]));
    expect(by["etc"]!.mode).toBe(0o040755);
    expect(by["etc/passwd"]!.mode).toBe(0o100640);
    expect(new TextDecoder().decode(by["etc/passwd"]!.data)).toBe("root:x:0:0:root:/root:/bin/sh\n");
    expect([by["etc/owned"]!.mode, by["etc/owned"]!.uid, by["etc/owned"]!.gid, by["etc/owned"]!.size]).toEqual([0o104755, 1000, 2000, 0]);
    expect(by["usr"]!.mode).toBe(0o041777);
    expect(Buffer.compare(by["usr/big"]!.data, big)).toBe(0);
    expect(by["usr/link"]!.mode).toBe(0o120777);
    expect(new TextDecoder().decode(by["usr/link"]!.data)).toBe("big");
    expect([by["dev/console"]!.mode, by["dev/console"]!.rmajor, by["dev/console"]!.rminor]).toEqual([0o020600, 5, 1]);
    expect([by["dev/sda"]!.mode, by["dev/sda"]!.rmajor, by["dev/sda"]!.rminor]).toEqual([0o060660, 8, 0]);
    expect(by["run-fifo"]!.mode).toBe(0o010600);
    expect(by["ünï-çode ∂"]!.size).toBe(1);
    expect(m.every((x) => x.mtime === 1_700_000_000)).toBe(true);
    // inode numbers: 1, 2, 3 ... in archive order; a directory has 2 links, anything else 1
    expect(m.map((x) => x.ino)).toEqual(m.map((_, i) => i + 1));
    expect(by["etc"]!.nlink).toBe(2);
    expect(by["etc/passwd"]!.nlink).toBe(1);
  });

  it("an empty archive is just the trailer; a file of 0 bytes has no data and no padding", async () => {
    expect(readCpioRef(await write([]))).toEqual([]);
    const a = await write([file("zero", "")]);
    const m = readCpioRef(a);
    expect(m).toHaveLength(1);
    expect(m[0]!.size).toBe(0);
    expect(a.length).toBe(planCpio([file("zero", "")]).size);
  });

  it("hard links: the names share one inode number and a link count, the data is stored once with the LAST name, and every name has the first name's mode and owner", async () => {
    const d = pattern(1000, 4);
    const entries: CpioEntry[] = [
      dir("bin"),
      { ...file("bin/busybox", d, 0o755), uid: 7, gid: 8 },
      { ...base, path: "bin/sh", kind: "hardlink", mode: 0o600, target: "bin/busybox" },
      file("bin/other", "o"),
      { ...base, path: "bin/ls", kind: "hardlink", mode: 0o600, target: "bin/busybox" },
    ];
    const a = await write(entries);
    expect(a.length).toBe(planCpio(entries).size);
    const m = readCpioRef(a);
    const [bb, sh, other, ls] = [m[1]!, m[2]!, m[3]!, m[4]!];
    expect([bb.ino, sh.ino, ls.ino].every((x) => x === bb.ino)).toBe(true);
    expect(other.ino).not.toBe(bb.ino);
    expect([bb.nlink, sh.nlink, ls.nlink, other.nlink]).toEqual([3, 3, 3, 1]);
    expect([bb.size, sh.size, ls.size]).toEqual([0, 0, 1000]);
    expect(Buffer.compare(ls.data, d)).toBe(0);
    for (const x of [bb, sh, ls]) expect([x.mode, x.uid, x.gid]).toEqual([0o100755, 7, 8]);
  });

  it("a file's data may come from a source that is read again for each writing, in any chunk sizes, and a source that gives other than its size fails in words", async () => {
    const d = pattern(300_001, 2);
    const src = (parts: Uint8Array[], size: number): CpioEntry => ({ ...base, path: "f", kind: "file", mode: 0o644, data: { size, chunks: () => parts } });
    const cut = (b: Uint8Array, n: number): Uint8Array[] => Array.from({ length: Math.ceil(b.length / n) }, (_, i) => b.slice(i * n, (i + 1) * n));
    const a = await write([src(cut(d, 7777), d.length)]);
    expect(Buffer.compare(readCpioRef(a)[0]!.data, d)).toBe(0);
    await expect(write([src(cut(d.slice(0, 100), 10), d.length)])).rejects.toThrow(/gave 100 bytes but its size was 300001/);
    await expect(write([src(cut(d, 5000), 10)])).rejects.toThrow(/more bytes than its size|gave more/);
  });

  it("refuses in words what newc cannot carry or the kernel would not unpack", () => {
    const code = (e: CpioEntry[]): string => {
      try { planCpio(e); } catch (x) { return (x as BootfileError).code + ": " + (x as Error).message; }
      return "ok";
    };
    // a file of 4 GiB: only its declared size is needed, nothing is allocated
    const huge: CpioEntry = { ...base, path: "huge", kind: "file", mode: 0o644, data: { size: 0x100000000, chunks: () => [] } };
    expect(code([huge])).toMatch(/^cpio_file_too_big: "huge" is 4\.00 GiB.*4 GiB or more cannot go into the initramfs/);
    expect(code([{ ...huge, data: { size: 0xffffffff, chunks: () => [] } }])).toBe("ok"); // the largest the format can say
    expect(code([file("a".repeat(4096), "x")])).toMatch(/^cpio_name_too_long/);
    expect(code([file("a".repeat(4095), "x")])).toBe("ok");
    expect(code([file("é".repeat(2048), "x")])).toMatch(/^cpio_name_too_long/); // 4096 bytes in UTF-8
    expect(code([{ ...file("u", "x"), uid: 2 ** 32 }])).toMatch(/^cpio_field_range: the owner of "u" is 4294967296/);
    expect(code([{ ...file("u", "x"), gid: -1 }])).toMatch(/^cpio_field_range: the group/);
    expect(code([{ ...file("u", "x"), mtime: 2 ** 32 }])).toMatch(/^cpio_field_range: the modification time/);
    expect(code([{ ...file("u", "x"), mode: 0o17777 }])).toMatch(/^cpio_field_range: the mode/);
    expect(code([{ ...base, path: "d", kind: "char", mode: 0o600, major: 2 ** 32, minor: 0 }])).toMatch(/^cpio_field_range: the major device number/);
    expect(code([file("x", "1"), file("x", "2")])).toMatch(/^cpio_duplicate/);
    expect(code([file("no/parent", "1")])).toMatch(/^cpio_parent_missing: "no\/parent" comes before its directory "no"/);
    expect(code([file("f", "1"), file("f/child", "2")])).toMatch(/^cpio_parent_missing/); // a file is not a directory
    expect(code([file("../up", "1")])).toMatch(/^cpio_bad_path/);
    expect(code([file("/abs", "1")])).toMatch(/^cpio_bad_path/);
    expect(code([file("a//b", "1")])).toMatch(/^cpio_bad_path/);
    expect(code([{ ...base, path: "l", kind: "hardlink", mode: 0, target: "nothing" }])).toMatch(/^cpio_bad_link/);
    expect(code([dir("d"), { ...base, path: "l", kind: "hardlink", mode: 0, target: "d" }])).toMatch(/^cpio_bad_link/); // not a regular file
    expect(code([{ ...base, path: "s", kind: "symlink", mode: 0o777 }])).toMatch(/^cpio_bad_link/);
  });

  it("a stream that is cancelled stops reading its sources", async () => {
    let opened = 0;
    let finished = false;
    const e: CpioEntry = { ...base, path: "f", kind: "file", mode: 0o644, data: { size: 10_000_000, chunks: async function* () { opened++; try { for (let i = 0; i < 10; i++) yield new Uint8Array(1_000_000); } finally { finished = true; } } } };
    const r = cpioStream([e]).getReader();
    await r.read(); // the member's header
    await r.read(); // the first piece of the source
    await r.cancel();
    expect(opened).toBe(1);
    expect(finished).toBe(true);
  });

  it("the output is the same bytes every time (pinned: the SHA-256 of a small archive)", async () => {
    const entries = [dir("a"), file("a/b", "hello\n"), { ...base, path: "a/c", kind: "symlink" as const, mode: 0o777, target: "b" }];
    const one = await write(entries);
    const two = await collect(new ReadableStream({ async start(c) { for await (const ch of cpioChunks(planCpio(entries))) c.enqueue(ch); c.close(); } }));
    expect(Buffer.compare(one, two)).toBe(0);
    expect(readCpioRef(one).map((m) => m.name)).toEqual(["a", "a/b", "a/c"]); // read by the independent reader before it is pinned
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(one).digest("hex")).toBe("3fdc5fb5e79ae20fcc27e6283e87fd160387bae6a8e0ad61ef4a59b6171c9ad6");
  });
});

// System tools that already exist on the Mac (read only, on a file in a temporary directory): skipped where they are not there, and never on another platform's different tool.
const hasTool = (cmd: string): boolean => process.platform === "darwin" && spawnSync("/usr/bin/which", [cmd]).status === 0;

describe.runIf(hasTool("cpio") && hasTool("bsdtar"))("cpio newc against the system's own tools (macOS: cpio, bsdtar)", () => {
  it("`cpio -it` and `bsdtar -tvf` list our archive, and `gzip -t` accepts it compressed", async () => {
    const dirPath = tempDir("bootfile-test-");
    const entries: CpioEntry[] = [dir("etc"), file("etc/hosts", "127.0.0.1 localhost\n"), { ...base, path: "etc/h2", kind: "hardlink", mode: 0, target: "etc/hosts" }, { ...base, path: "etc/l", kind: "symlink", mode: 0o777, target: "hosts" }, dir("dev"), { ...base, path: "dev/null", kind: "char", mode: 0o666, major: 1, minor: 3 }];
    const a = await write(entries);
    const p = join(dirPath, "a.cpio");
    writeFileSync(p, a);
    const t = spawnSync("/usr/bin/cpio", ["-it", "-F", p], { encoding: "utf8" });
    expect(t.status).toBe(0);
    expect(t.stderr).toMatch(/blocks/);
    expect(t.stdout.split("\n").filter(Boolean)).toEqual(["etc", "etc/hosts", "etc/h2", "etc/l", "dev", "dev/null"]);
    const bt = spawnSync("/usr/bin/bsdtar", ["-tvf", p], { encoding: "utf8" });
    expect(bt.status).toBe(0);
    expect(bt.stdout).toMatch(/drwxr-xr-x .* etc\n/);
    expect(bt.stdout).toMatch(/-rw-r--r-- .* 20 .* etc\/h2 link to etc\/hosts|-rw-r--r-- .* etc\/h2/);
    expect(bt.stdout).toMatch(/lrwxrwxrwx .* etc\/l -> hosts/);
    expect(bt.stdout).toMatch(/crw-rw-rw- .* dev\/null/);
    // only listing was done: nothing was extracted. Now the same archive compressed by the platform, tested by gzip and read back by zlib
    const gz = await collect(new Blob([a as BlobPart]).stream().pipeThrough(new CompressionStream("gzip")));
    writeFileSync(p + ".gz", gz);
    expect(spawnSync("/usr/bin/gzip", ["-t", p + ".gz"], { encoding: "utf8" }).status).toBe(0);
    expect(Buffer.compare(gunzipSync(readFileSync(p + ".gz")), a)).toBe(0);
    expect(existsSync(p)).toBe(true);
  });
});
