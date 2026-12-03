// A kernel's module directory on disk (`/lib/modules/<release>` of an installed or unpacked kernel package) as a `ModuleSource`.
import { readFile, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { BootfileError } from "../errors.ts";
import type { ModuleSource } from "../modules.ts";

const optional = async (p: string): Promise<string | undefined> => {
  try {
    return await readFile(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

const MODULE_FILE = /\.ko(\.xz|\.gz|\.zst)?$/;

/** Every module file under `root`, as paths relative to it with `/`, sorted. Symbolic links (a package's `build` and `source` links) are not followed. */
export async function listModuleFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && MODULE_FILE.test(e.name)) out.push(p);
    }
  };
  await walk("");
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * `dir` is the directory named after the kernel release. With a `modules.dep` in it that file (and `modules.alias`) is used as it is; without one, the module files are listed and the
 * TypeScript depmod works the graph out from them. `modules.builtin` is used when present.
 */
export async function readModuleDir(dir: string, release?: string): Promise<ModuleSource> {
  const root = resolve(dir);
  const dep = await optional(join(root, "modules.dep"));
  const files = dep === undefined ? await listModuleFiles(root) : undefined;
  if (dep === undefined && files!.length === 0) {
    throw new BootfileError("modules_no_index", `${root} has no modules.dep and no module files (.ko, .ko.xz, .ko.gz), so there is nothing to read the drivers from. It should be the directory named after the kernel release (/lib/modules/<release>).`);
  }
  return {
    release: release ?? basename(root),
    ...(dep !== undefined ? { dep } : { files: files! }),
    alias: await optional(join(root, "modules.alias")),
    builtin: await optional(join(root, "modules.builtin")),
    async read(path) {
      if (path.startsWith("/") || path.split("/").includes("..")) throw new BootfileError("modules_bad_dep", `the module path ${JSON.stringify(path)} leaves the module directory.`);
      return new Uint8Array(await readFile(join(root, path)));
    },
  };
}
