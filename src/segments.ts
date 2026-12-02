// A disk file is a list of segments laid end to end: bytes already in memory, a run of zeros, or a source that is read again each time the file is written. The list is
// turned into a pull-based stream, so the file is never held whole: a consumer that reads slowly makes the sources wait (Web Streams back-pressure).
import { BootfileError } from "./errors.ts";

/** What a stream segment is read from: called once per writing of the file; must give exactly `length` bytes each time. */
export type ByteSource = () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

export type Segment =
  | { kind: "bytes"; data: Uint8Array }
  | { kind: "zeros"; length: number }
  | { kind: "source"; length: number; open: ByteSource; label: string };

/** The largest piece a zero run or a byte array is handed to the consumer in. */
export const CHUNK = 1024 * 1024;

export const bytes = (data: Uint8Array): Segment => ({ kind: "bytes", data });
export const zeros = (length: number): Segment => ({ kind: "zeros", length });

export function segmentLength(s: Segment): number {
  return s.kind === "bytes" ? s.data.length : s.length;
}

export function totalLength(segs: readonly Segment[]): number {
  let n = 0;
  for (const s of segs) n += segmentLength(s);
  return n;
}

/** The segments as chunks, in order. A source that gives more or fewer bytes than its declared length fails the whole file in words (it would shift everything after it). */
export async function* segmentChunks(segs: readonly Segment[]): AsyncGenerator<Uint8Array> {
  for (const s of segs) {
    if (s.kind === "bytes") {
      // a copy, so that a consumer that transfers (detaches) a chunk cannot break a later writing from the same array
      for (let at = 0; at < s.data.length; at += CHUNK) yield s.data.slice(at, Math.min(s.data.length, at + CHUNK));
    } else if (s.kind === "zeros") {
      for (let left = s.length; left > 0; left -= CHUNK) yield new Uint8Array(Math.min(left, CHUNK));
    } else {
      let got = 0;
      for await (const c of s.open()) {
        got += c.length;
        if (got > s.length) throw new BootfileError("source_changed", `${s.label} gave more than the ${s.length} bytes it was measured at: its input changed between the measuring pass and the writing pass, so the file would be shifted and is not written.`);
        yield c;
      }
      if (got !== s.length) throw new BootfileError("source_changed", `${s.label} gave ${got} bytes but was measured at ${s.length}: its input changed between the measuring pass and the writing pass, so the file would be shifted and is not written.`);
    }
  }
}

/** The segments as a ReadableStream of bytes. Each call starts a new, independent writing. */
export function segmentStream(segs: readonly Segment[]): ReadableStream<Uint8Array> {
  let it: AsyncGenerator<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      it ??= segmentChunks(segs);
      const r = await it.next();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    async cancel() {
      await it?.return(undefined);
    },
  });
}
