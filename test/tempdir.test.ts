// The suite leaves no temporary directory behind. It once did: every test that made one with tempDir() had to remove it itself, most did it only at the end of the happy path, and the
// directories (some of about 200 MB each) piled up in the system's temporary directory run after run. tempDir() now records what it made and an `after` hook removes it.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "./helpers/expect.ts";
import { removeTempDirs, tempDir } from "./helpers/fixtures.ts";

const leaky = new URL("./fixtures/leaky.ts", import.meta.url).pathname;

describe("temporary directories", () => {
  it("removeTempDirs removes what tempDir made, and only what is still there", () => {
    const a = tempDir("bootfile-test-");
    const b = tempDir("bootfile-test-");
    writeFileSync(join(a, "f"), "x");
    expect(existsSync(a)).toBe(true);
    expect(removeTempDirs()).toBe(2);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
    expect(removeTempDirs()).toBe(0);
  });

  for (const mode of ["forget", "throw"] as const) {
    it(`a test file that makes a directory and ${mode === "forget" ? "forgets it" : "then fails"} leaves nothing in the temporary directory (a child run under its own TMPDIR)`, () => {
      const scratch = tempDir("bootfile-test-");
      // (NODE_TEST_CONTEXT is how Node tells a test file it is run by a runner; left in, the child would not run as a runner of its own)
      const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
      const r = spawnSync(process.execPath, ["--test", leaky], { encoding: "utf8", env: { ...env, TMPDIR: scratch, LEAK_MODE: mode } });
      // the child wrote its 1 MiB file: if it had been left, the directory would be here
      expect(r.status === 0, `child status ${r.status}`).toBe(mode === "forget");
      expect(readdirSync(scratch)).toEqual([]);
    });
  }
});
