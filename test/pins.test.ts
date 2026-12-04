// bundle/pins.json (what the published bundle is made from) says the same as ci/packages.tsv (what the boot jobs boot): one set of packages, one set of checksums.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "./helpers/expect.ts";

interface Pin { name: string; version: string; source: string; sourceVersion: string; licence: string; path: string; sha256: string }
const pins = JSON.parse(readFileSync(new URL("../bundle/pins.json", import.meta.url), "utf8")) as { snapshot: string; packages: Record<string, Pin[]> };
const rows = readFileSync(new URL("../ci/packages.tsv", import.meta.url), "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("#")).map((l) => l.split("\t"));

describe("bundle/pins.json", () => {
  it("has the snapshot of ci/packages.tsv", () => {
    expect(rows.find((r) => r[0] === "SNAPSHOT")![1]).toBe(pins.snapshot);
  });

  for (const arch of ["amd64", "arm64"]) {
    it(`lists for ${arch} the kernel, the loader and busybox that ci/packages.tsv lists, with the same version, path and sha256`, () => {
      const csv = rows.filter((r) => r[0] === arch);
      expect(csv.length).toBe(3);
      expect(pins.packages[arch]!.length).toBe(3);
      for (const r of csv) {
        const p = pins.packages[arch]!.find((x) => x.name === r[1]);
        expect(p, `${r[1]} is in pins.json`).toBeDefined();
        expect([p!.version, p!.path, p!.sha256]).toEqual([r[2], r[3], r[4]]);
        expect(p!.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    });
  }

  it("names a source package, its version and a licence for every package", () => {
    for (const list of Object.values(pins.packages)) for (const p of list) {
      expect(p.source.length).toBeGreaterThan(0);
      expect(p.sourceVersion.length).toBeGreaterThan(0);
      expect(p.licence).toMatch(/GPL/);
    }
  });
});
