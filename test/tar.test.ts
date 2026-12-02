import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "./helpers/expect.ts";
import { readTar } from "../src/node/tar.ts";
import type { TarEntry } from "../src/node/tar.ts";
import { BootfileError } from "../src/errors.ts";
import { tempDir } from "./helpers/fixtures.ts";
import { buildTar, header } from "./helpers/tar.ts";

async function entriesOf(bytes: Uint8Array): Promise<TarEntry[]> {
  const dir = tempDir("bootfile-test-");
  const p = join(dir, "a.tar");
  await writeFile(p, bytes);
  const fh = await open(p, "r");
  try {
    const out: TarEntry[] = [];
    for await (const e of readTar(fh)) out.push(e);
    return out;
  } finally {
    await fh.close();
  }
}

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const block = (b: Uint8Array): Uint8Array => cat(b, new Uint8Array((512 - (b.length % 512)) % 512));
const enc = new TextEncoder();
const hdr = (name: string, flag: string, size: number, extra: Partial<{ mode: number; uid: number; gid: number; mtime: number; link: string }> = {}): Uint8Array =>
  header(name, { mode: 0o644, uid: 0, gid: 0, size, mtime: 0, flag, link: "", major: 0, minor: 0, ...extra });

describe("the tar reader", () => {
  it("reads every member type, with modes, owners, times, link targets, device numbers and where the data is", async () => {
    const list = await entriesOf(buildTar([
      { path: "d/", mode: 0o700, uid: 5, gid: 6, mtime: 1_700_000_000 },
      { path: "d/f", data: "hello", mode: 0o755 },
      { path: "s", type: "symlink", linkpath: "d/f" },
      { path: "h", type: "hardlink", linkpath: "d/f" },
      { path: "c", type: "char", devmajor: 5, devminor: 1 },
      { path: "b", type: "block", devmajor: 8, devminor: 2 },
      { path: "p", type: "fifo" },
    ]));
    expect(list.map((e) => [e.path, e.kind])).toEqual([["d/", "dir"], ["d/f", "file"], ["s", "symlink"], ["h", "hardlink"], ["c", "char"], ["b", "block"], ["p", "fifo"]]);
    expect(list[0]).toMatchObject({ mode: 0o700, uid: 5, gid: 6, mtime: 1_700_000_000 });
    expect(list[1]).toMatchObject({ size: 5, mode: 0o755, dataOffset: 1024 });
    expect([list[2]!.linkname, list[3]!.linkname]).toEqual(["d/f", "d/f"]);
    expect([list[4]!.major, list[4]!.minor, list[5]!.major, list[5]!.minor]).toEqual([5, 1, 8, 2]);
  });

  it("a path or link target over 100 bytes comes through a pax record", async () => {
    const long = "a/".repeat(80) + "file";
    const list = await entriesOf(buildTar([{ path: long, data: "x" }, { path: "l", type: "symlink", linkpath: "b/".repeat(70) + "t" }]));
    expect(list[0]!.path).toBe(long);
    expect(list[1]!.linkname).toBe("b/".repeat(70) + "t");
  });

  it("GNU long names (type L and K), the ustar prefix field, pax numbers and base-256 numbers are read", async () => {
    const name = "g/".repeat(70) + "long";
    const link = "k/".repeat(70) + "target";
    const gnu = cat(
      hdr("././@LongLink", "L", name.length + 1), block(enc.encode(name + "\0")),
      hdr("././@LongLink", "K", link.length + 1), block(enc.encode(link + "\0")),
      hdr("short", "2", 0), 
    );
    const withPrefix = hdr("tail", "0", 0);
    withPrefix.set(enc.encode("pre/fix"), 345);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : withPrefix[i]!;
    withPrefix.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    const rec = (k: string, v: string): string => { let n = k.length + v.length + 3; n += String(n).length; if (String(n).length + k.length + v.length + 3 !== n) n++; return `${n} ${k}=${v}\n`; };
    const paxText = enc.encode(rec("uid", "4000000000") + rec("mtime", "1700000000.75") + rec("size", "3"));
    const big = hdr("big", "0", 0);
    big.fill(0, 124, 136);
    big[124] = 0x80; big[135] = 7; // base-256: size 7
    sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : big[i]!;
    big.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    const all = cat(gnu, withPrefix, hdr("PaxHeader", "x", paxText.length), block(paxText), hdr("p", "0", 3), block(enc.encode("abc")), big, block(enc.encode("1234567")), new Uint8Array(1024));
    const list = await entriesOf(all);
    expect(list[0]).toMatchObject({ path: name, kind: "symlink", linkname: link });
    expect(list[1]!.path).toBe("pre/fix/tail");
    expect(list[2]).toMatchObject({ path: "p", uid: 4_000_000_000, mtime: 1_700_000_000, size: 3 });
    expect(list[3]).toMatchObject({ path: "big", size: 7 });
  });

  it("a damaged header (checksum), a truncated member, a stray tail and an unsupported member type are refused in words", async () => {
    const good = buildTar([{ path: "f", data: "hello" }]);
    const bad = good.slice();
    bad[0] = bad[0]! ^ 1;
    await expect(entriesOf(bad)).rejects.toThrow(/fails its checksum/);
    await expect(entriesOf(good.slice(0, 512 + 3))).rejects.toThrow(BootfileError);
    await expect(entriesOf(cat(good.slice(0, 512 + 512), new Uint8Array(100)))).rejects.toThrow(/stray bytes/);
    await expect(entriesOf(cat(hdr("sparse", "S", 0), new Uint8Array(1024)))).rejects.toThrow(/type "S"/);
    expect(await entriesOf(new Uint8Array(0))).toEqual([]);
  });
});
