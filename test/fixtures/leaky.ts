// Run by test/tempdir.test.ts in a child process (it is not a test file of its own: the name does not end in .test.ts). It makes a temporary directory with a file in it and never removes it,
// and with LEAK_MODE=throw then fails, as a test that dies halfway would.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { tempDir } from "../helpers/fixtures.ts";

it("makes a temporary directory, writes into it and forgets it", () => {
  const dir = tempDir("bootfile-test-");
  writeFileSync(join(dir, "big"), new Uint8Array(1 << 20));
  if (process.env.LEAK_MODE === "throw") throw new Error("the test failed before it could clean up");
});
