// ELF module fixtures written by hand: a relocatable object with a `.text`, a `.modinfo` and a section name table, which is all the module reader looks at. No toolchain is involved,
// so the bytes are exactly what the options say.
export interface ElfModOptions {
  /** `key=value` strings of the `.modinfo` section (each ends in a NUL). */
  modinfo?: string[];
  /** ELF e_machine. Default 62 (x86-64); 183 is arm64. */
  machine?: number;
  /** 1 writes the big-endian byte in the identification (the rest of the file stays little endian: the reader must refuse before reading it). */
  dataEncoding?: 1 | 2;
  /** 1 writes the 32-bit class byte. */
  elfClass?: 1 | 2;
  /** No `.modinfo` section at all. */
  noModinfo?: boolean;
  /** Write the section count as 0 and the string table index as 0xffff, with the real values in section 0 (the ELF extended numbering). */
  extended?: boolean;
  /** Extra bytes to put after the modinfo text inside the section (not NUL separated strings), for a section that ends without a NUL. */
  rawTail?: Uint8Array;
  /** A section that is NOBITS (like .bss) between .text and .modinfo, with a size larger than the file. */
  bss?: boolean;
  /** Make the `.modinfo` size larger than the file. */
  oversizeModinfo?: boolean;
}

const enc = new TextEncoder();

export function elfModule(o: ElfModOptions = {}): Uint8Array {
  const text = new Uint8Array(16).fill(0x90);
  const modinfoBytes = (() => {
    const parts = (o.modinfo ?? []).map((s) => enc.encode(s + "\0"));
    const n = parts.reduce((a, p) => a + p.length, 0) + (o.rawTail?.length ?? 0);
    const b = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { b.set(p, at); at += p.length; }
    if (o.rawTail) b.set(o.rawTail, at);
    return b;
  })();
  // section names
  const names: string[] = ["", ".text", ...(o.bss ? [".bss"] : []), ...(o.noModinfo ? [] : [".modinfo"]), ".shstrtab"];
  const nameAt = new Map<string, number>();
  let strtab = new Uint8Array(0);
  {
    const parts: Uint8Array[] = [];
    let at = 0;
    for (const n of names) { nameAt.set(n, at); const b = enc.encode(n + "\0"); parts.push(b); at += b.length; }
    strtab = new Uint8Array(at);
    at = 0;
    for (const p of parts) { strtab.set(p, at); at += p.length; }
  }
  type Sec = { name: string; type: number; offset: number; size: number; link?: number };
  const body: Uint8Array[] = [];
  let pos = 64;
  const place = (b: Uint8Array): number => { const at = pos; body.push(b); pos += b.length; return at; };
  const secs: Sec[] = [{ name: "", type: 0, offset: 0, size: 0 }];
  secs.push({ name: ".text", type: 1, offset: place(text), size: text.length });
  if (o.bss) secs.push({ name: ".bss", type: 8, offset: pos, size: 1 << 30 });
  if (!o.noModinfo) secs.push({ name: ".modinfo", type: 1, offset: place(modinfoBytes), size: o.oversizeModinfo ? modinfoBytes.length + 100000 : modinfoBytes.length });
  const strIndex = secs.length;
  secs.push({ name: ".shstrtab", type: 3, offset: place(strtab), size: strtab.length });
  const shoff = pos;
  const shnum = secs.length;
  if (o.extended) { secs[0]!.size = shnum; secs[0]!.link = strIndex; }
  const out = new Uint8Array(shoff + shnum * 64);
  let at = 0;
  for (const b of body) { out.set(b, 64 + at); at += b.length; }
  const dv = new DataView(out.buffer);
  out.set([0x7f, 0x45, 0x4c, 0x46, o.elfClass ?? 2, o.dataEncoding ?? 1, 1], 0);
  dv.setUint16(16, 1, true); // ET_REL
  dv.setUint16(18, o.machine ?? 62, true);
  dv.setUint32(20, 1, true);
  dv.setBigUint64(40, BigInt(shoff), true);
  dv.setUint16(52, 64, true); // e_ehsize
  dv.setUint16(58, 64, true); // e_shentsize
  dv.setUint16(60, o.extended ? 0 : shnum, true);
  dv.setUint16(62, o.extended ? 0xffff : strIndex, true);
  secs.forEach((s, i) => {
    const h = shoff + i * 64;
    dv.setUint32(h, nameAt.get(s.name) ?? 0, true);
    dv.setUint32(h + 4, s.type, true);
    dv.setBigUint64(h + 24, BigInt(s.offset), true);
    dv.setBigUint64(h + 32, BigInt(s.size), true);
    dv.setUint32(h + 40, s.link ?? 0, true);
  });
  return out;
}

/** A module with the given `.modinfo` lines, for brevity. */
export const mod = (modinfo: string[], extra: Omit<ElfModOptions, "modinfo"> = {}): Uint8Array => elfModule({ ...extra, modinfo });
