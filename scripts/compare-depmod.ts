// Compare the modules.dep and modules.alias the TypeScript depmod wrote for a (reduced) module tree with what the real `depmod -b` writes for the same tree.
//
//   node scripts/compare-depmod.ts <module directory, named after the kernel release, holding the .ko files and our modules.dep and modules.alias>
//
// The directory is copied to a temporary place, depmod -b is run on the copy (the tree itself is not touched), and the two are read with the library's own parser and compared: the same modules,
// for each module the same set of dependencies (the order may differ: depmod lists them as it finds them, this lists them in load order), and the same alias lines the same number of times.
// Fails (status 1) on any difference, and prints each.
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseModules } from "../src/modules.ts";

function main(): void {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: compare-depmod.ts <module directory>");
  const root = resolve(dir);
  const release = basename(root);
  const work = mkdtempSync(join(tmpdir(), "bundle-depmod-"));
  try {
    mkdirSync(join(work, "lib/modules"), { recursive: true });
    cpSync(root, join(work, "lib/modules", release), { recursive: true });
    const run = spawnSync("depmod", ["-b", work, release], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`depmod -b failed (${run.status}): ${run.stderr}${run.error ?? ""}`);
    if (run.stderr.trim() !== "") process.stdout.write(`depmod said: ${run.stderr.trim().split("\n").slice(0, 10).join(" | ")}\n`);
    const text = (base: string, f: string): string => readFileSync(join(base, f), "utf8");
    const mine = parseModules({ dep: text(root, "modules.dep"), alias: text(root, "modules.alias") });
    const ref = parseModules({ dep: text(join(work, "lib/modules", release), "modules.dep"), alias: text(join(work, "lib/modules", release), "modules.alias") });
    const problems: string[] = [];
    for (const p of ref.deps.keys()) if (!mine.deps.has(p)) problems.push(`only depmod lists the module ${p}`);
    for (const p of mine.deps.keys()) if (!ref.deps.has(p)) problems.push(`only the TypeScript depmod lists the module ${p}`);
    let same = 0;
    for (const [p, want] of ref.deps) {
      const got = mine.deps.get(p);
      if (!got) continue;
      if ([...want].sort().join(" ") === [...got].sort().join(" ")) same++;
      else problems.push(`${p}: depmod says [${want.join(" ")}], the TypeScript depmod says [${got.join(" ")}]`);
    }
    const count = (xs: [string, string][]): Map<string, number> => {
      const m = new Map<string, number>();
      for (const [pat, mod] of xs) m.set(`${pat} ${mod}`, (m.get(`${pat} ${mod}`) ?? 0) + 1);
      return m;
    };
    const a = count(ref.aliases), b = count(mine.aliases);
    let sameAlias = 0;
    for (const [k, n] of a) { const g = b.get(k) ?? 0; sameAlias += Math.min(n, g); if (g !== n) problems.push(`alias ${k}: depmod has it ${n} times, the TypeScript depmod ${g}`); }
    for (const [k, n] of b) if (!a.has(k)) problems.push(`alias ${k}: only the TypeScript depmod has it (${n} times)`);
    const line = `${release}: ${ref.deps.size} modules in depmod's modules.dep, ${mine.deps.size} in ours, ${same} with the same dependency set; ${ref.aliases.length} alias lines in depmod's modules.alias, ${mine.aliases.length} in ours, ${sameAlias} matched; ${problems.length} differences`;
    process.stdout.write(line + "\n");
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- TypeScript depmod against depmod -b on the reduced tree: ${line}\n`);
    for (const p of problems.slice(0, 40)) process.stdout.write(`  ${p}\n`);
    if (problems.length > 0) process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  main();
} catch (e) {
  process.stderr.write(`compare-depmod: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
