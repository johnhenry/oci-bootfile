// A kernel's module directory on disk (`/lib/modules/<release>` of an installed or unpacked kernel package) as a `ModuleSource`.
import { readFile } from "node:fs/promises";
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

/** `dir` is the directory named after the kernel release. It must hold `modules.dep`; `modules.alias` and `modules.builtin` are used when present. */
export async function readModuleDir(dir: string, release?: string): Promise<ModuleSource> {
  const root = resolve(dir);
  const dep = await optional(join(root, "modules.dep"));
  if (dep === undefined) {
    throw new BootfileError("modules_no_index", `${root} has no modules.dep. It is the index depmod writes; for an unpacked kernel package run \`depmod -b <root> <release>\` on the tree (the package's own scripts do it when it is installed).`);
  }
  return {
    release: release ?? basename(root),
    dep,
    alias: await optional(join(root, "modules.alias")),
    builtin: await optional(join(root, "modules.builtin")),
    async read(path) {
      if (path.startsWith("/") || path.split("/").includes("..")) throw new BootfileError("modules_bad_dep", `the module path ${JSON.stringify(path)} leaves the module directory.`);
      return new Uint8Array(await readFile(join(root, path)));
    },
  };
}
