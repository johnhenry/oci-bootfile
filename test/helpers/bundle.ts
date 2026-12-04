// A bundle archive made in memory for the reader's tests, from parts, with hooks to make the manifest or the archive lie. (The pipeline's own writer is scripts/make-bundle.mjs, tested
// in test/make-bundle.test.ts.)
import { createHash } from "node:crypto";
import { BUNDLE_SCHEMA } from "../../src/bundle.ts";
import type { BootArch } from "../../src/arch.ts";
import type { BundleArch, BundleFile, BundleManifest, BundlePackage } from "../../src/bundle.ts";
import { buildTar } from "./tar.ts";

export interface MakeArchSpec {
  kernel: Uint8Array;
  loader: Uint8Array;
  busybox: Uint8Array;
  release: string;
  /** Module files by path relative to the module directory ("kernel/drivers/net/virtio_net.ko"). */
  modules?: Record<string, Uint8Array>;
  dep?: string;
  alias?: string;
  builtin?: string;
}

export interface MakeBundleSpec {
  version?: string;
  arches: Partial<Record<BootArch, MakeArchSpec>>;
  packages?: BundlePackage[];
  /** Changes applied to the manifest before it is written. */
  tamper?: (m: BundleManifest) => void;
  /** Members written into the archive as they are, after the manifest. */
  extra?: Record<string, Uint8Array>;
  /** Members of the archive to leave out (the manifest still lists them). */
  omit?: string[];
}

const hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

export const PACKAGES: BundlePackage[] = [
  { name: "linux-image-test", version: "6.12.117-1", arch: "amd64", source: "linux", sourceVersion: "6.12.117-1", licence: "GPL-2.0-only" },
  { name: "systemd-boot-efi", version: "257.13-1", arch: "amd64", source: "systemd", sourceVersion: "257.13-1", licence: "LGPL-2.1-or-later" },
  { name: "busybox-static", version: "1:1.37.0-6", arch: "amd64", source: "busybox", sourceVersion: "1:1.37.0-6", licence: "GPL-2.0-only" },
];

export function makeBundle(spec: MakeBundleSpec): { tar: Uint8Array; manifest: BundleManifest } {
  const packages = spec.packages ?? PACKAGES;
  const [kernelPkg, loaderPkg, busyPkg] = [packages[0]!, packages[1] ?? packages[0]!, packages[2] ?? packages[0]!];
  const files: BundleFile[] = [];
  const data = new Map<string, Uint8Array>();
  const add = (path: string, bytes: Uint8Array, role: BundleFile["role"], arch: BootArch, pkg: BundlePackage): void => {
    files.push({ path, size: bytes.length, sha256: hex(bytes), role, arch, package: pkg.name });
    data.set(path, bytes);
  };
  const enc = new TextEncoder();
  const arches: Partial<Record<BootArch, BundleArch>> = {};
  for (const [k, a] of Object.entries(spec.arches) as [BootArch, MakeArchSpec][]) {
    const dir = `${k}/modules/${a.release}`;
    add(`${k}/vmlinuz`, a.kernel, "kernel", k, kernelPkg);
    add(`${k}/systemd-boot.efi`, a.loader, "loader", k, loaderPkg);
    add(`${k}/busybox`, a.busybox, "busybox", k, busyPkg);
    for (const [p, b] of Object.entries(a.modules ?? {})) add(`${dir}/${p}`, b, "module", k, kernelPkg);
    const ba: BundleArch = { kernel: `${k}/vmlinuz`, loader: `${k}/systemd-boot.efi`, busybox: `${k}/busybox`, modules: { release: a.release, dir } };
    if (a.dep !== undefined) { add(`${dir}/modules.dep`, enc.encode(a.dep), "modules.dep", k, kernelPkg); ba.modules.dep = `${dir}/modules.dep`; }
    if (a.alias !== undefined) { add(`${dir}/modules.alias`, enc.encode(a.alias), "modules.alias", k, kernelPkg); ba.modules.alias = `${dir}/modules.alias`; }
    if (a.builtin !== undefined) { add(`${dir}/modules.builtin`, enc.encode(a.builtin), "modules.builtin", k, kernelPkg); ba.modules.builtin = `${dir}/modules.builtin`; }
    arches[k] = ba;
  }
  const manifest: BundleManifest = {
    schema: BUNDLE_SCHEMA,
    version: spec.version ?? "0.0.0-test",
    createdAt: "2026-12-03T00:00:00Z",
    publisher: { repository: "johnhenry/oci-bootfile", revision: "0".repeat(40) },
    packages,
    arches,
    files,
  };
  spec.tamper?.(manifest);
  const omit = new Set(spec.omit ?? []);
  const entries = [
    { path: "manifest.json", type: "file" as const, data: JSON.stringify(manifest, null, 1) },
    ...[...data].filter(([p]) => !omit.has(p)).map(([path, d]) => ({ path, type: "file" as const, data: d })),
    ...Object.entries(spec.extra ?? {}).map(([path, d]) => ({ path, type: "file" as const, data: d })),
  ];
  return { tar: buildTar(entries), manifest };
}
