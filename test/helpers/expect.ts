// A small `expect` and `describe` for node:test, so that the tests read as assertions and need nothing installed. Only the matchers the tests use are here.
import { AssertionError } from "node:assert";
import { describe as nodeDescribe, it } from "node:test";
import { inspect } from "node:util";

export { it };

type Suite = (name: string, fn: () => void | Promise<void>) => unknown;
export const describe: Suite & { runIf(cond: boolean): Suite } = Object.assign(
  (name: string, fn: () => void | Promise<void>) => nodeDescribe(name, fn),
  { runIf: (cond: boolean): Suite => (name, fn) => nodeDescribe(name, { skip: !cond }, fn) },
);

const show = (v: unknown): string => inspect(v, { depth: 4, maxStringLength: 300, maxArrayLength: 20 });

function equals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b) || a.byteLength !== b.byteLength) return false;
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (a instanceof Map && b instanceof Map) return a.size === b.size && [...a].every(([k, v]) => b.has(k) && equals(v, b.get(k)));
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => equals((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function subset(actual: unknown, want: unknown): boolean {
  if (typeof want !== "object" || want === null) return Object.is(actual, want);
  if (typeof actual !== "object" || actual === null) return false;
  if (ArrayBuffer.isView(want)) return equals(actual, want);
  return Object.entries(want).every(([k, v]) => subset((actual as Record<string, unknown>)[k], v));
}

function matches(thrown: unknown, want: unknown): boolean {
  if (want === undefined) return true;
  const msg = thrown instanceof Error ? thrown.message : String(thrown);
  if (want instanceof RegExp) return want.test(msg);
  if (typeof want === "string") return msg.includes(want);
  if (typeof want === "function") return thrown instanceof (want as new (...a: never[]) => unknown);
  return false;
}

class Matchers {
  private actual: unknown;
  private message: string | undefined;
  private negate: boolean;
  constructor(actual: unknown, message: string | undefined, negate: boolean) {
    this.actual = actual;
    this.message = message;
    this.negate = negate;
  }
  get not(): Matchers { return new Matchers(this.actual, this.message, !this.negate); }
  get rejects(): { toThrow(want?: unknown): Promise<void> } {
    const actual = this.actual;
    return {
      toThrow: async (want?: unknown): Promise<void> => {
        let thrown: unknown;
        let did = false;
        try { await actual; } catch (e) { thrown = e; did = true; }
        this.check(did && matches(thrown, want), `a promise that rejects with ${show(want)}`, did ? `rejected with ${show(thrown instanceof Error ? thrown.message : thrown)}` : "resolved");
      },
    };
  }
  private check(ok: boolean, expected: string, got: string): void {
    if (ok === this.negate) {
      throw new AssertionError({ message: `${this.message ? this.message + ": " : ""}expected ${this.negate ? "not " : ""}${expected}, got ${got}`, stackStartFn: this.check });
    }
  }
  toBe(v: unknown): void { this.check(Object.is(this.actual, v), show(v), show(this.actual)); }
  toEqual(v: unknown): void { this.check(equals(this.actual, v), show(v), show(this.actual)); }
  toMatchObject(v: unknown): void { this.check(subset(this.actual, v), `an object like ${show(v)}`, show(this.actual)); }
  toBeDefined(): void { this.check(this.actual !== undefined, "a defined value", "undefined"); }
  toBeUndefined(): void { this.check(this.actual === undefined, "undefined", show(this.actual)); }
  toBeGreaterThan(n: number | bigint): void { this.check((this.actual as number) > n, `more than ${n}`, show(this.actual)); }
  toBeGreaterThanOrEqual(n: number | bigint): void { this.check((this.actual as number) >= n, `at least ${n}`, show(this.actual)); }
  toBeLessThan(n: number | bigint): void { this.check((this.actual as number) < n, `less than ${n}`, show(this.actual)); }
  toBeLessThanOrEqual(n: number | bigint): void { this.check((this.actual as number) <= n, `at most ${n}`, show(this.actual)); }
  toHaveLength(n: number): void { this.check((this.actual as { length: number }).length === n, `length ${n}`, `length ${(this.actual as { length: number }).length}`); }
  toContain(v: unknown): void {
    const a = this.actual;
    const ok = typeof a === "string" ? a.includes(v as string) : Array.isArray(a) ? a.some((x) => Object.is(x, v)) : false;
    this.check(ok, `to contain ${show(v)}`, show(a));
  }
  toMatch(re: RegExp | string): void {
    const a = this.actual;
    this.check(typeof a === "string" && (typeof re === "string" ? a.includes(re) : re.test(a)), `to match ${show(re)}`, show(a));
  }
  toThrow(want?: unknown): void {
    let thrown: unknown;
    let did = false;
    try { (this.actual as () => unknown)(); } catch (e) { thrown = e; did = true; }
    this.check(did && matches(thrown, want), `a function that throws${want === undefined ? "" : " " + show(want)}`, did ? `threw ${show(thrown instanceof Error ? thrown.message : thrown)}` : "no throw");
  }
}

export function expect(actual: unknown, message?: string): Matchers {
  return new Matchers(actual, message, false);
}
