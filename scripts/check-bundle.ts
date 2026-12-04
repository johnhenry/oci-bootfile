// Read a bundle archive with this repository's own reader (src/bundle.ts), exactly as a consumer would, and print what it found.
//
//   node scripts/check-bundle.ts <bundle.tar> [--sha256 <hex>]
//
// Fails (status 1) when the reader refuses the archive (a size, a checksum, an unlisted or missing file, a manifest it does not understand), or when the architecture's parts are unusable:
// the module tree must resolve virtio_net, virtio_blk and ext4 with all their dependencies from the bundle's own modules.dep, and the kernel and loader must pass the writer's own checks.
import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkEfiBinary, checkStaticElf } from "../src/arch.ts";
import { readBundle, sha256Hex } from "../src/bundle.ts";
import { planModules } from "../src/modules.ts";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { sha256: { type: "string" } } });
  if (positionals.length !== 1) throw new Error("usage: check-bundle.ts <bundle.tar> [--sha256 <hex>]");
  const bytes = new Uint8Array(readFileSync(positionals[0]!));
  const bundle = await readBundle(bytes, values.sha256 ? { expectSha256: values.sha256 } : {});
  const m = bundle.manifest;
  const lines = [`### Bundle ${m.version} read by the repository's own reader`, `- archive: ${bytes.length} bytes, sha256 ${await sha256Hex(bytes)}`, `- schema ${m.schema}, made ${m.createdAt} by ${m.publisher.repository} at ${m.publisher.revision}`, `- ${m.files.length} files listed, every size and sha256 checked, no unlisted file`];
  for (const arch of bundle.arches) {
    const p = bundle.parts(arch);
    checkEfiBinary(p.kernel, arch, "the bundle's kernel");
    checkEfiBinary(p.loader, arch, "the bundle's boot loader");
    checkStaticElf(p.busybox, arch, "the bundle's busybox");
    if (!p.modules) throw new Error(`the bundle has no module tree for ${arch}`);
    if (p.modules.dep === undefined || p.modules.alias === undefined) throw new Error(`the bundle has no modules.dep and modules.alias for ${arch}`);
    const plan = await planModules(p.modules, { load: ["virtio_net", "virtio_blk", "ext4"] });
    lines.push(`- ${arch}: release ${p.release}, ${m.files.filter((f) => f.role === "module").length} modules; virtio_net, virtio_blk and ext4 resolve from modules.dep with ${plan.files.length} modules in all`);
    for (const s of bundle.sources(arch)) lines.push(`  - ${s}`);
  }
  process.stdout.write(lines.join("\n") + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}

main().catch((e: unknown) => {
  process.stderr.write(`check-bundle: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
