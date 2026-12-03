// A decoder for the .xz container with the LZMA2 filter, in plain TypeScript: what Linux kernel modules are compressed with (`CONFIG_MODULE_COMPRESS_XZ`, Debian's choice), so that the
// disk writer can put ready-to-load `.ko` files in the initramfs and the machine's busybox needs no xz support. Not a general xz tool: the whole input and output are held in memory
// (a kernel module is a few hundred KiB), only the LZMA2 filter is accepted (no BCJ or delta filter in front of it), and a file with a stream footer's index that disagrees with the
// blocks is refused. Checks are verified: CRC-32, CRC-64 and SHA-256 (the three an `xz` writes), none (type 0) is accepted as it is.
//
// Format references: the xz file format specification (tukaani.org/xz/xz-file-format.txt) and the LZMA decoding procedure of the LZMA SDK. Pure: no DOM, no Node.
import { BootfileError } from "./errors.ts";
import { crc32 } from "./crc32.ts";
import { Sha256 } from "./sha256.ts";

const MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const FOOTER_MAGIC = [0x59, 0x5a];
/** Refuse an output larger than this (a kernel module is far smaller; this only stops a bomb). */
export const XZ_MAX_OUTPUT = 512 * 1024 * 1024;

function bad(why: string): never { throw new BootfileError("xz_bad", `the xz data is not readable: ${why}.`); }

export function isXz(b: Uint8Array): boolean {
  return b.length >= 6 && MAGIC.every((m, i) => b[i] === m);
}

// ---------- CRC-64 (ECMA-182, reflected, as xz uses) ----------
let CRC64: BigUint64Array | undefined;
function crc64(data: Uint8Array): bigint {
  if (!CRC64) {
    CRC64 = new BigUint64Array(256);
    const poly = 0xc96c5795d7870f42n;
    for (let n = 0; n < 256; n++) {
      let c = BigInt(n);
      for (let k = 0; k < 8; k++) c = c & 1n ? poly ^ (c >> 1n) : c >> 1n;
      CRC64[n] = c;
    }
  }
  let c = 0xffffffffffffffffn;
  for (let i = 0; i < data.length; i++) c = CRC64[Number((c ^ BigInt(data[i]!)) & 0xffn)]! ^ (c >> 8n);
  return ~c & 0xffffffffffffffffn;
}

// ---------- the LZMA2 / LZMA decoder ----------
class Lzma2 {
  out: Uint8Array;
  pos = 0;
  /** Where the dictionary starts: a match may not reach before it. */
  dictStart = 0;
  // range decoder
  private src: Uint8Array = new Uint8Array(0);
  private sp = 0;
  private range = 0;
  private code = 0;
  // model
  private lc = 0; private lp = 0; private pb = 0;
  private state = 0;
  private rep0 = 0; private rep1 = 0; private rep2 = 0; private rep3 = 0;
  private isMatch = new Uint16Array(12 << 4);
  private isRep = new Uint16Array(12);
  private isRepG0 = new Uint16Array(12);
  private isRepG1 = new Uint16Array(12);
  private isRepG2 = new Uint16Array(12);
  private isRep0Long = new Uint16Array(12 << 4);
  private posSlot = new Uint16Array(4 << 6);
  private posSpecial = new Uint16Array(115);
  private align = new Uint16Array(16);
  private lenChoice = new Uint16Array(2); private lenLow = new Uint16Array(16 << 3); private lenMid = new Uint16Array(16 << 3); private lenHigh = new Uint16Array(256);
  private repChoice = new Uint16Array(2); private repLow = new Uint16Array(16 << 3); private repMid = new Uint16Array(16 << 3); private repHigh = new Uint16Array(256);
  private literal = new Uint16Array(0);

  private readonly maxOut: number;
  constructor(expected: number | undefined, maxOut: number) {
    this.maxOut = maxOut;
    this.out = new Uint8Array(Math.min(Math.max(expected ?? 65536, 4096), maxOut));
  }

  private room(n: number): void {
    if (this.pos + n <= this.out.length) return;
    if (this.pos + n > this.maxOut) throw new BootfileError("xz_too_big", `the xz data unpacks to more than ${this.maxOut} bytes; refused.`);
    let size = this.out.length;
    while (size < this.pos + n) size *= 2;
    const bigger = new Uint8Array(Math.min(size, this.maxOut));
    bigger.set(this.out.subarray(0, this.pos));
    this.out = bigger;
  }

  resetState(): void {
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
    for (const a of [this.isMatch, this.isRep, this.isRepG0, this.isRepG1, this.isRepG2, this.isRep0Long, this.posSlot, this.posSpecial, this.align, this.lenChoice, this.lenLow, this.lenMid, this.lenHigh, this.repChoice, this.repLow, this.repMid, this.repHigh, this.literal]) a.fill(1024);
  }

  setProps(d: number): void {
    if (d >= 9 * 5 * 5) bad("bad LZMA properties");
    this.lc = d % 9; d = (d - this.lc) / 9;
    this.lp = d % 5; this.pb = (d - this.lp) / 5;
    if (this.lc + this.lp > 4) bad("an LZMA2 chunk with lc + lp over 4");
    this.literal = new Uint16Array(0x300 << (this.lc + this.lp));
  }

  copyUncompressed(data: Uint8Array): void {
    this.room(data.length);
    this.out.set(data, this.pos);
    this.pos += data.length;
  }

  private bit(p: Uint16Array, i: number): number {
    if (this.range < 0x1000000) {
      if (this.sp >= this.src.length) bad("an LZMA chunk ends early");
      this.range *= 256;
      this.code = this.code * 256 + this.src[this.sp++]!;
    }
    const prob = p[i]!;
    const bound = (this.range >>> 11) * prob;
    if (this.code < bound) {
      this.range = bound;
      p[i] = prob + ((2048 - prob) >>> 5);
      return 0;
    }
    this.range -= bound;
    this.code -= bound;
    p[i] = prob - (prob >>> 5);
    return 1;
  }

  private direct(n: number): number {
    let r = 0;
    for (; n > 0; n--) {
      if (this.range < 0x1000000) {
        if (this.sp >= this.src.length) bad("an LZMA chunk ends early");
        this.range *= 256;
        this.code = this.code * 256 + this.src[this.sp++]!;
      }
      this.range = this.range >>> 1;
      let b = 0;
      if (this.code >= this.range) { this.code -= this.range; b = 1; }
      r = ((r << 1) | b) >>> 0;
    }
    return r;
  }

  private tree(p: Uint16Array, base: number, bits: number): number {
    let m = 1;
    for (let i = 0; i < bits; i++) m = (m << 1) + this.bit(p, base + m);
    return m - (1 << bits);
  }

  private reverse(p: Uint16Array, base: number, bits: number): number {
    let m = 1, sym = 0;
    for (let i = 0; i < bits; i++) {
      const b = this.bit(p, base + m);
      m = (m << 1) + b;
      sym |= b << i;
    }
    return sym;
  }

  private length(choice: Uint16Array, low: Uint16Array, mid: Uint16Array, high: Uint16Array, posState: number): number {
    if (this.bit(choice, 0) === 0) return this.tree(low, posState << 3, 3);
    if (this.bit(choice, 1) === 0) return 8 + this.tree(mid, posState << 3, 3);
    return 16 + this.tree(high, 0, 8);
  }

  /** Decode one LZMA chunk: `unpacked` bytes of output from the `packed` bytes. */
  chunk(packed: Uint8Array, unpacked: number): void {
    this.src = packed;
    this.sp = 0;
    if (packed.length < 5 || packed[0] !== 0) bad("an LZMA chunk does not start with a range coder header");
    this.range = 0xffffffff;
    this.code = ((packed[1]! * 256 + packed[2]!) * 256 + packed[3]!) * 256 + packed[4]!;
    this.sp = 5;
    this.room(unpacked);
    const end = this.pos + unpacked;
    const out = this.out;
    const pbMask = (1 << this.pb) - 1;
    const lpMask = (1 << this.lp) - 1;
    while (this.pos < end) {
      const pos = this.pos - this.dictStart;
      const posState = pos & pbMask;
      const st = this.state;
      if (this.bit(this.isMatch, (st << 4) + posState) === 0) {
        // a literal byte
        const prev = pos > 0 ? out[this.pos - 1]! : 0;
        const base = 0x300 * (((pos & lpMask) << this.lc) + (prev >> (8 - this.lc)));
        let sym = 1;
        if (st >= 7) {
          if (this.rep0 >= pos) bad("a match reaches before the start of the data");
          let matchByte = out[this.pos - this.rep0 - 1]!;
          let offs = 0x100;
          do {
            matchByte <<= 1;
            const matchBit = matchByte & offs;
            const b = this.bit(this.literal, base + offs + matchBit + sym);
            sym = (sym << 1) | b;
            offs &= b ? matchBit : ~matchBit;
          } while (sym < 0x100);
        } else {
          do sym = (sym << 1) | this.bit(this.literal, base + sym); while (sym < 0x100);
        }
        out[this.pos++] = sym & 0xff;
        this.state = st < 4 ? 0 : st < 10 ? st - 3 : st - 6;
        continue;
      }
      let len: number;
      if (this.bit(this.isRep, st) === 0) {
        // a match with a new distance
        this.rep3 = this.rep2; this.rep2 = this.rep1; this.rep1 = this.rep0;
        len = this.length(this.lenChoice, this.lenLow, this.lenMid, this.lenHigh, posState);
        this.state = st < 7 ? 7 : 10;
        const slot = this.tree(this.posSlot, (len < 4 ? len : 3) << 6, 6);
        let dist = slot;
        if (slot >= 4) {
          const nbits = (slot >>> 1) - 1;
          dist = ((2 | (slot & 1)) << nbits) >>> 0;
          if (slot < 14) dist += this.reverse(this.posSpecial, dist - slot - 1, nbits);
          else {
            dist += this.direct(nbits - 4) * 16;
            dist += this.reverse(this.align, 0, 4);
          }
        }
        if (dist === 0xffffffff) bad("an end marker inside an LZMA2 chunk");
        this.rep0 = dist;
      } else {
        if (pos === 0) bad("a repeated match at the start of the data");
        if (this.bit(this.isRepG0, st) === 0) {
          if (this.bit(this.isRep0Long, (st << 4) + posState) === 0) {
            // a one byte match at the last distance
            if (this.rep0 >= pos) bad("a match reaches before the start of the data");
            out[this.pos] = out[this.pos - this.rep0 - 1]!;
            this.pos++;
            this.state = st < 7 ? 9 : 11;
            continue;
          }
        } else {
          let d: number;
          if (this.bit(this.isRepG1, st) === 0) d = this.rep1;
          else {
            if (this.bit(this.isRepG2, st) === 0) d = this.rep2;
            else { d = this.rep3; this.rep3 = this.rep2; }
            this.rep2 = this.rep1;
          }
          this.rep1 = this.rep0;
          this.rep0 = d;
        }
        len = this.length(this.repChoice, this.repLow, this.repMid, this.repHigh, posState);
        this.state = st < 7 ? 8 : 11;
      }
      len += 2;
      if (this.rep0 >= pos) bad("a match reaches before the start of the data");
      if (this.pos + len > end) bad("a match runs past the end of its chunk");
      for (let i = 0, from = this.pos - this.rep0 - 1; i < len; i++) out[this.pos + i] = out[from + i]!;
      this.pos += len;
    }
    // the decoder's last normalisation, then the chunk must have used its bytes exactly
    if (this.range < 0x1000000) { this.range *= 256; this.code = this.code * 256 + (this.src[this.sp++] ?? 0); }
    if (this.sp !== packed.length || this.code !== 0) bad("an LZMA chunk's size or its end check does not match");
  }
}

// ---------- the container ----------
function vli(b: Uint8Array, at: number): [number, number] {
  let v = 0;
  for (let i = 0; i < 9; i++) {
    const x = b[at + i];
    if (x === undefined) return bad("a number is cut off");
    v += (x & 0x7f) * 2 ** (7 * i);
    if (!(x & 0x80)) {
      if (i > 0 && x === 0) bad("a number is not in its shortest form");
      return [v, at + i + 1];
    }
  }
  return bad("a number is too long");
}

const u32 = (b: Uint8Array, at: number): number => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
const CHECK_SIZE: Record<number, number> = { 0: 0, 1: 4, 4: 8, 10: 32 };

function checkBlock(type: number, data: Uint8Array, stored: Uint8Array): void {
  if (type === 1) { if (crc32(data) !== u32(stored, 0)) bad("a block's CRC-32 does not match"); }
  else if (type === 4) {
    let want = 0n;
    for (let i = 7; i >= 0; i--) want = (want << 8n) | BigInt(stored[i]!);
    if (crc64(data) !== want) bad("a block's CRC-64 does not match");
  } else if (type === 10) {
    const d = new Sha256().update(data).digest();
    for (let i = 0; i < 32; i++) if (d[i] !== stored[i]) bad("a block's SHA-256 does not match");
  }
}

/** Decompress an .xz file (one or more streams, each with LZMA2 blocks). Throws a BootfileError for anything else or for data that does not check. */
export function xzDecode(input: Uint8Array, maxOut = XZ_MAX_OUTPUT): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  let at = 0;
  let streams = 0;
  if (input.length === 0) bad("it is empty");
  while (at < input.length) {
    if (streams > 0) { // stream padding between concatenated streams: zeros in multiples of four
      let z = at;
      while (z < input.length && input[z] === 0) z++;
      if (z === input.length) break;
      if ((z - at) % 4 !== 0) bad("stream padding is not a multiple of four bytes");
      at = z;
    }
    if (!isXz(input.subarray(at))) bad(at === 0 ? "it does not start with the xz signature (fd 37 7a 58 5a 00)" : "bytes follow the stream that are not another stream");
    if (at + 12 > input.length) bad("the stream header is cut off");
    if (crc32(input.subarray(at + 6, at + 8)) !== u32(input, at + 8)) bad("the stream header's checksum does not match");
    const checkType = input[at + 7]! & 0x0f;
    if (input[at + 6] !== 0 || (input[at + 7]! & 0xf0) !== 0) bad("unknown stream flags");
    const checkSize = CHECK_SIZE[checkType];
    if (checkSize === undefined) bad(`check type ${checkType} is not supported (CRC-32, CRC-64, SHA-256 and none are)`);
    at += 12;
    let blocks = 0;
    streams++;
    const records: [number, number][] = [];
    for (;;) {
      const hs = input[at];
      if (hs === undefined) bad("the stream is cut off before its index");
      if (hs === 0) break; // the index
      const hsize = (hs! + 1) * 4;
      if (at + hsize > input.length) bad("a block header is cut off");
      const h = input.subarray(at, at + hsize);
      if (crc32(h.subarray(0, hsize - 4)) !== u32(h, hsize - 4)) bad("a block header's checksum does not match");
      const flags = h[1]!;
      if (flags & 0x3c) bad("unknown block flags");
      let p = 2;
      let csize: number | undefined, usize: number | undefined;
      if (flags & 0x40) [csize, p] = vli(h, p);
      if (flags & 0x80) [usize, p] = vli(h, p);
      if ((flags & 3) !== 0) bad("a filter other than LZMA2 comes first (BCJ, delta, ...); only plain LZMA2 is supported");
      let id: number, psize: number;
      [id, p] = vli(h, p);
      [psize, p] = vli(h, p);
      if (id !== 0x21 || psize !== 1) bad("the block's filter is not LZMA2");
      const dictByte = h[p]!;
      if (dictByte > 40) bad("a bad LZMA2 dictionary size");
      for (let i = p + 1; i < hsize - 4; i++) if (h[i] !== 0) bad("a block header's padding is not zero");
      at += hsize;

      const lz = new Lzma2(usize, maxOut - total);
      const dataStart = at;
      let needProps = true, needDict = true;
      for (;;) {
        const c = input[at++];
        if (c === undefined) return bad("the LZMA2 data is cut off");
        if (c === 0) break;
        if (c === 1 || c === 2) {
          if (c === 1) { lz.dictStart = lz.pos; needDict = false; } else if (needDict) bad("an LZMA2 chunk needs a dictionary reset first");
          const n = (input[at]! * 256 + input[at + 1]!) + 1;
          at += 2;
          if (at + n > input.length) bad("an uncompressed LZMA2 chunk is cut off");
          lz.copyUncompressed(input.subarray(at, at + n));
          at += n;
        } else if (c >= 0x80) {
          const mode = (c >>> 5) & 3;
          const un = ((c & 0x1f) * 65536 + input[at]! * 256 + input[at + 1]!) + 1;
          const pk = (input[at + 2]! * 256 + input[at + 3]!) + 1;
          at += 4;
          if (mode === 3) { lz.dictStart = lz.pos; needDict = false; }
          else if (needDict) bad("an LZMA2 chunk needs a dictionary reset first");
          if (mode >= 2) { lz.setProps(input[at++]!); needProps = false; }
          else if (needProps) bad("an LZMA2 chunk needs its properties first");
          if (mode >= 1) lz.resetState();
          if (at + pk > input.length) bad("an LZMA2 chunk is cut off");
          lz.chunk(input.subarray(at, at + pk), un);
          at += pk;
        } else bad(`an LZMA2 chunk has the control byte ${c}`);
      }
      const data = lz.out.subarray(0, lz.pos);
      if (usize !== undefined && usize !== data.length) bad("a block unpacks to a different size than its header says");
      if (csize !== undefined && csize !== at - dataStart) bad("a block's compressed size differs from its header");
      const unpaddedSize = hsize + (at - dataStart) + checkSize;
      while ((at - dataStart) % 4 !== 0) { if (input[at++] !== 0) bad("block padding is not zero"); }
      if (at + checkSize > input.length) bad("a block's check is cut off");
      checkBlock(checkType, data, input.subarray(at, at + checkSize));
      at += checkSize;
      parts.push(data);
      total += data.length;
      records.push([unpaddedSize, data.length]);
      blocks++;
    }
    // the index: its records must say what the blocks were
    const indexStart = at;
    at++;
    let n: number;
    [n, at] = vli(input, at);
    if (n !== blocks) bad("the index counts a different number of blocks");
    for (let i = 0; i < n; i++) {
      let u: number, s: number;
      [u, at] = vli(input, at);
      [s, at] = vli(input, at);
      if (u !== records[i]![0] || s !== records[i]![1]) bad("the index disagrees with a block");
    }
    while ((at - indexStart) % 4 !== 0) { if (input[at++] !== 0) bad("index padding is not zero"); }
    if (at + 4 + 12 > input.length) bad("the index or footer is cut off");
    if (crc32(input.subarray(indexStart, at)) !== u32(input, at)) bad("the index's checksum does not match");
    at += 4;
    const f = input.subarray(at, at + 12);
    if (crc32(f.subarray(4, 10)) !== u32(f, 0)) bad("the stream footer's checksum does not match");
    if (f[10] !== FOOTER_MAGIC[0] || f[11] !== FOOTER_MAGIC[1]) bad("the stream footer's signature is wrong");
    if ((u32(f, 4) + 1) * 4 !== at - indexStart) bad("the footer's index size is wrong");
    at += 12;
  }
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!.slice();
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return all;
}
