import { spawnSync } from "node:child_process";
import { describe, expect, it } from "./helpers/expect.ts";
import { BootfileError } from "../src/errors.ts";
import { isXz, xzDecode } from "../src/xz.ts";
import { pattern } from "./helpers/fixtures.ts";

const enc = new TextEncoder();
// echo 'hello hello hello hello, xz' | xz -9e --check=crc32
const SMALL = Uint8Array.from(Buffer.from("/Td6WFoAAAFpIt42BMAZHCEBHAAAAAAAAAAAACh5JyXgABsAEV0ANBlJ7o3pVgrneZ14qbF3AAAAAAAAoZ6dswABMRzW7trykEKZDQEAAAAAAVla", "base64"));

const haveXz = spawnSync("xz", ["--version"]).status === 0;
function xz(data: Uint8Array, ...args: string[]): Uint8Array {
  const r = spawnSync("xz", ["-c", ...args], { input: data, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`xz failed: ${r.stderr}`);
  return new Uint8Array(r.stdout);
}

/** Something like a kernel module: text-like runs, repeated structures and noise. */
function moduleLike(n: number): Uint8Array {
  const noise = pattern(n, 9);
  const out = new Uint8Array(n);
  const words = ["virtio_net", "net_failover", "register_netdev", "kmalloc", "__x86_return_thunk", "\0\0\0\0\0\0\0\0"].map((w) => enc.encode(w));
  let o = 0;
  for (let i = 0; o < n; i++) {
    const kind = (noise[i % noise.length]! + i) % 7;
    if (kind < 3) { const w = words[noise[(i * 3) % noise.length]! % words.length]!; out.set(w.subarray(0, Math.min(w.length, n - o)), o); o += w.length; }
    else if (kind < 5) { const len = 8 + (noise[(i * 5) % noise.length]! % 200); for (let k = 0; k < len && o < n; k++) out[o++] = noise[(i * 11 + k) % noise.length]!; }
    else { const len = 4 + (noise[(i * 7) % noise.length]! % 60); const from = Math.max(0, o - 1 - (noise[(i * 13) % noise.length]! * 7 % Math.max(1, o))); for (let k = 0; k < len && o < n; k++) { out[o] = out[from + k]!; o++; } }
  }
  return out;
}

describe("xz decoder", () => {
  it("decodes a small file written by xz (CRC-32 check)", () => {
    expect(isXz(SMALL)).toBe(true);
    expect(new TextDecoder().decode(xzDecode(SMALL))).toBe("hello hello hello hello, xz\n");
  });

  it("refuses data that is not xz, a damaged file, a wrong check and a cut-off file, in words", () => {
    expect(isXz(enc.encode("plain"))).toBe(false);
    const code = (f: () => unknown): string => { try { f(); } catch (e) { return e instanceof BootfileError ? e.code : String(e); } return "no error"; };
    expect(code(() => xzDecode(enc.encode("plain text, not xz")))).toBe("xz_bad");
    const flipped = SMALL.slice(); flipped[flipped.length - 20]! ^= 1; // inside the index/footer area or the check
    expect(code(() => xzDecode(flipped))).toBe("xz_bad");
    const dataFlip = SMALL.slice(); dataFlip[26]! ^= 0x10; // inside the compressed data
    expect(code(() => xzDecode(dataFlip))).toBe("xz_bad");
    expect(code(() => xzDecode(SMALL.subarray(0, SMALL.length - 5)))).toBe("xz_bad");
    expect(code(() => xzDecode(new Uint8Array(0)))).toBe("xz_bad");
  });

  it("stops a decompression bomb at the output limit", () => {
    expect(() => xzDecode(SMALL, 10)).toThrow(/more than 10 bytes|bytes/);
  });

  describe.runIf(haveXz)("against the system's xz (its output must be reproduced byte for byte)", () => {
    const sample = moduleLike(300_000);
    const cases: [string, string[]][] = [
      ["default settings", []],
      ["-0 (small dictionary)", ["-0"]],
      ["-9e, CRC-64 check", ["-9e", "--check=crc64"]],
      ["SHA-256 check", ["--check=sha256"]],
      ["no check", ["--check=none"]],
      ["the kernel's way: CRC-32 and a 1 MiB dictionary", ["--check=crc32", "--lzma2=dict=1MiB"]],
      ["lc=0 lp=2 pb=0", ["--lzma2=lc=0,lp=2,pb=0"]],
      ["lc=4 lp=0 pb=4", ["--lzma2=lc=4,lp=0,pb=4"]],
      ["several blocks", ["--block-size=40000"]],
      ["fast mode (many literal runs)", ["--lzma2=mode=fast,nice=8"]],
    ];
    for (const [name, args] of cases) {
      it(name, () => {
        expect(xzDecode(xz(sample, ...args))).toEqual(sample);
      });
    }

    it("incompressible data (stored in uncompressed chunks), the empty file, and one byte", () => {
      const noise = pattern(200_000, 5);
      expect(xzDecode(xz(noise, "-1"))).toEqual(noise);
      expect(xzDecode(xz(new Uint8Array(0)))).toEqual(new Uint8Array(0));
      expect(xzDecode(xz(new Uint8Array([7])))).toEqual(new Uint8Array([7]));
    });

    it("runs of one byte (long matches at distance one) and a large zero run", () => {
      const zeros = new Uint8Array(3_000_000);
      expect(xzDecode(xz(zeros, "-6"))).toEqual(zeros);
      const mix = new Uint8Array(100_000).fill(0x41);
      mix.set(pattern(50_000, 2), 25_000);
      expect(xzDecode(xz(mix))).toEqual(mix);
    });

    it("two streams one after the other, with stream padding between them", () => {
      const a = moduleLike(20_000), b = pattern(5_000, 8);
      const joined = new Uint8Array([...xz(a), 0, 0, 0, 0, ...xz(b)]);
      const want = new Uint8Array([...a, ...b]);
      expect(xzDecode(joined)).toEqual(want);
    });
  });
});
