// Small stand-ins for what a caller supplies, for the tests: a PE file that passes the header check (it is not a kernel and nothing runs it), a static ELF, and images made from layers
// through the library's own layer reader.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { gzipSync } from "node:zlib";
import type { FileEntry } from "../../src/rootfs.ts";
import { flattenLayers } from "../../src/node/layers.ts";
import { buildTar } from "./tar.ts";
import type { BuildEntry } from "./tar.ts";

const made = new Set<string>();

/**
 * A new empty temporary directory. Every directory made here is removed when the test file that asked for it has finished, whether its tests passed, failed or forgot to clean up
 * (the `after` hook below), so a suite leaves nothing behind. A test may still remove its own directory earlier.
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.add(dir);
  return dir;
}

/** Remove every directory `tempDir` made that is still there; returns how many it had to remove. */
export function removeTempDirs(): number {
  let n = 0;
  for (const dir of made) {
    if (existsSync(dir)) { rmSync(dir, { recursive: true, force: true }); n++; }
  }
  made.clear();
  return n;
}

after(() => { removeTempDirs(); });

/** A byte pattern that is not zero and not repeating, so a misplaced block shows up. */
export function pattern(n: number, seed = 1): Uint8Array {
  const b = new Uint8Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    b[i] = (x >>> 16) & 255;
  }
  return b;
}

/** A file with a PE header for `machine` (0x8664 x86-64, 0xaa64 arm64), padded with a pattern to `size`. */
export function fakePe(machine: number, size = 4096, seed = 3): Uint8Array {
  const b = pattern(size, seed);
  b.fill(0, 0, 0x100);
  b[0] = 0x4d; b[1] = 0x5a;
  b[0x3c] = 0x80;
  b.set([0x50, 0x45, 0, 0, machine & 255, machine >> 8], 0x80);
  return b;
}

/** A static 64-bit little-endian ELF header for ELF machine `machine` (62 x86-64, 183 aarch64) with `phTypes` as its program headers, padded to `size`. */
export function fakeElf(machine: number, phTypes: number[] = [1], size = 2048, seed = 5): Uint8Array {
  const b = pattern(size, seed);
  b.fill(0, 0, 64 + phTypes.length * 56);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  b[16] = 2; // ET_EXEC
  b[18] = machine & 255;
  b[19] = machine >> 8;
  b[32] = 64; // e_phoff
  b[54] = 56; // e_phentsize
  b[56] = phTypes.length;
  phTypes.forEach((t, i) => { b[64 + i * 56] = t; });
  return b;
}

export interface TestLayer { bytes: Uint8Array }

/** A layer: a gzip compressed tar of `entries`. */
export function layer(entries: BuildEntry[], compress = true): TestLayer {
  const tar = buildTar(entries);
  return { bytes: compress ? gzipSync(tar) : tar };
}

/** The flat walk of these layers (base first), read by the library's own layer reader. */
export async function imageFs(layers: TestLayer[]): Promise<{ files: FileEntry[]; fs: FileEntry[]; close(): Promise<void> }> {
  const dir = tempDir("bootfile-test-");
  try {
    const sources = layers.map((l, i) => {
      const path = join(dir, `l${i}`);
      writeFileSync(path, l.bytes);
      return { path, offset: 0, length: l.bytes.length, label: `layer ${i + 1}` };
    });
    const flat = await flattenLayers(sources);
    return { files: flat.files, fs: flat.files, close: async () => { await flat.close(); rmSync(dir, { recursive: true, force: true }); } };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

export async function collect(s: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  const r = s.getReader();
  for (;;) {
    const x = await r.read();
    if (x.done) break;
    parts.push(x.value);
    n += x.value.length;
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
