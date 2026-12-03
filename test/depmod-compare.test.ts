// The TypeScript depmod against the real one, on whole kernels. CI unpacks Debian's amd64 and arm64 kernel packages (which ship the modules but no modules.dep), runs `depmod -b` on a copy
// of each tree, and points DEPMOD_COMPARE at those trees (colon separated module directories holding the modules and depmod's modules.dep and modules.alias). This test reads every module
// with the TypeScript depmod and compares, for every module, its dependency list, and for every alias, its line. Without DEPMOD_COMPARE it is skipped.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "./helpers/expect.ts";
import { depmod } from "../src/depmod.ts";
import type { ModuleFile } from "../src/depmod.ts";
import { parseModules } from "../src/modules.ts";
import { listModuleFiles } from "../src/node/modules.ts";
import { xzDecode } from "../src/xz.ts";

const roots = (process.env.DEPMOD_COMPARE ?? "").split(":").filter((x) => x !== "");

async function* unpacked(root: string, paths: string[]): AsyncGenerator<ModuleFile> {
  for (const path of paths) {
    const raw = new Uint8Array(readFileSync(join(root, path)));
    yield { path, data: path.endsWith(".xz") ? xzDecode(raw) : path.endsWith(".gz") ? new Uint8Array(gunzipSync(raw)) : raw };
  }
}

const sample = <T>(xs: T[], n = 25): T[] => xs.slice(0, n);

describe.runIf(roots.length > 0)("the TypeScript depmod against depmod -b on whole kernels", () => {
  for (const root of roots) {
    it(root, async () => {
      const paths = await listModuleFiles(root);
      const builtin = readFileSync(join(root, "modules.builtin"), "utf8");
      const t0 = Date.now();
      const mine = await depmod(unpacked(root, paths), { builtin });
      const ms = Date.now() - t0;
      const ref = parseModules({ dep: readFileSync(join(root, "modules.dep"), "utf8"), alias: readFileSync(join(root, "modules.alias"), "utf8") });

      // modules: the same set
      const onlyRef = [...ref.deps.keys()].filter((p) => !mine.tree.deps.has(p));
      const onlyMine = [...mine.tree.deps.keys()].filter((p) => !ref.deps.has(p));

      // dependencies: for every module in both, the same modules (as a set), and whether the order is the same too
      let sameSet = 0, sameOrder = 0, withDeps = 0, depEdges = 0;
      const depMismatch: string[] = [];
      for (const [p, want] of ref.deps) {
        const got = mine.tree.deps.get(p);
        if (got === undefined) continue;
        if (want.length > 0) withDeps++;
        depEdges += want.length;
        const a = [...want].sort().join(" "), b = [...got].sort().join(" ");
        if (a === b) {
          sameSet++;
          if (want.join(" ") === got.join(" ")) sameOrder++;
        } else {
          const w = new Set(want), g = new Set(got);
          depMismatch.push(`${p}: depmod has ${want.length}, this has ${got.length}; only depmod: [${want.filter((x) => !g.has(x)).join(" ")}] only this: [${got.filter((x) => !w.has(x)).join(" ")}]`);
        }
      }

      // aliases: every `alias pattern module` line of depmod is here the same number of times, and nothing more
      const count = (xs: [string, string][]): Map<string, number> => {
        const m = new Map<string, number>();
        for (const [pat, mod] of xs) { const k = `${pat} ${mod}`; m.set(k, (m.get(k) ?? 0) + 1); }
        return m;
      };
      const refA = count(ref.aliases), myA = count(mine.tree.aliases);
      const missingAlias: string[] = [], extraAlias: string[] = [];
      let sameAlias = 0;
      for (const [k, n] of refA) { const g = myA.get(k) ?? 0; sameAlias += Math.min(n, g); if (g < n) missingAlias.push(`${k} (depmod ${n}, this ${g})`); }
      for (const [k, n] of myA) { const w = refA.get(k) ?? 0; if (n > w) extraAlias.push(`${k} (this ${n}, depmod ${w})`); }

      const line = `${root}: ${paths.length} module files read in ${ms} ms; modules.dep lists ${ref.deps.size} modules, ${sameSet} with the same dependency set (${sameOrder} also in the same order; ${withDeps} have dependencies, ${depEdges} edges); modules.alias has ${ref.aliases.length} alias lines, ${sameAlias} matched, ${missingAlias.length} missing, ${extraAlias.length} extra; ${mine.notes.length} notes`;
      console.log(line);
      for (const n of mine.notes.slice(0, 10)) console.log(`  note: ${n}`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);

      expect(onlyRef, `modules only depmod lists: ${sample(onlyRef).join(", ")}`).toEqual([]);
      expect(onlyMine, `modules only this lists: ${sample(onlyMine).join(", ")}`).toEqual([]);
      expect(depMismatch, `dependency lists that differ (${depMismatch.length}):\n${sample(depMismatch).join("\n")}`).toEqual([]);
      expect(missingAlias, `alias lines depmod writes and this does not (${missingAlias.length}):\n${sample(missingAlias).join("\n")}`).toEqual([]);
      expect(extraAlias, `alias lines this writes and depmod does not (${extraAlias.length}):\n${sample(extraAlias).join("\n")}`).toEqual([]);
      expect(sameSet).toBe(ref.deps.size);
      expect(ref.deps.size).toBeGreaterThan(1000); // a real kernel, not an empty directory
    });
  }
});
