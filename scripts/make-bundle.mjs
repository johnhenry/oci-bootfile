#!/usr/bin/env node
// scripts/make-bundle.mjs: a staged directory -> manifest.json and a deterministic ustar archive with the manifest first. No dependencies (Node's own modules only).
//
//   node scripts/make-bundle.mjs --arch x86_64 --stage stage --pins bundle/pins.json --version 2026.12.1 --out out/bootfile-bundle-2026.12.1-x86_64.tar
//
// The stage directory holds, for the one architecture:
//   <arch>/vmlinuz   <arch>/systemd-boot.efi   <arch>/busybox   <arch>/modules/<release>/(kernel/**/*.ko, modules.dep, modules.alias, modules.builtin)
//   licences/<package name>.copyright   licences/SOURCES.txt
// Every file is listed in the manifest with its size and sha256, its role, and the Debian package it came from (from pins.json); a file it cannot classify stops the script.
// The archive is deterministic: members sorted by path after the manifest, owner 0, mode 0644, one fixed time (the pins' snapshot time), a ustar prefix for names over 100 bytes.
// The same stage, pins, version and environment (GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_RUN_ID) give the same bytes. The format is described in the README ("The kernel bundle").
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SCHEMA = "oci-bootfile.bundle/1";
const DEB_ARCH = { x86_64: "amd64", aarch64: "arm64" };

/** The time of a snapshot name such as 20261125T000000Z, in whole seconds. */
export function snapshotEpoch(snapshot) {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(snapshot);
  if (!m) throw new Error(`the snapshot ${JSON.stringify(snapshot)} is not of the form 20261125T000000Z`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
}

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(d, e.name);
  if (e.isSymbolicLink()) throw new Error(`${p} is a symbolic link; a bundle holds plain files only`);
  return e.isDirectory() ? walk(p) : [p];
});
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Make the manifest and the archive. Returns { manifest, tar } and writes nothing. */
export function makeBundle({ arch, stage, pins, version, env = {} }) {
  const debArch = DEB_ARCH[arch];
  if (!debArch) throw new Error(`--arch must be x86_64 or aarch64, not ${JSON.stringify(arch)}`);
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,58}$/.test(version ?? "")) throw new Error(`--version ${JSON.stringify(version)} must be a short plain version such as 2026.12.1`);
  const epoch = snapshotEpoch(pins.snapshot);
  const debs = pins.packages[debArch];
  if (!debs || debs.length === 0) throw new Error(`pins.json has no packages for ${debArch}`);
  const packages = debs.map((p) => ({
    name: p.name, version: p.version, arch: debArch, source: p.source, sourceVersion: p.sourceVersion, licence: p.licence,
    origin: `https://snapshot.debian.org/archive/debian/${pins.snapshot}/${p.path}`, sha256: p.sha256,
  }));
  const pkg = (prefix) => {
    const p = packages.find((x) => x.name === prefix || x.name.startsWith(prefix));
    if (!p) throw new Error(`pins.json has no package named ${prefix}*`);
    return p.name;
  };
  const kernelPkg = pkg("linux-image-"), loaderPkg = pkg("systemd-boot-efi"), busyPkg = pkg("busybox-static");

  const modulesRoot = path.join(stage, arch, "modules");
  if (!fs.existsSync(modulesRoot)) throw new Error(`${modulesRoot} does not exist`);
  const releases = fs.readdirSync(modulesRoot);
  if (releases.length !== 1) throw new Error(`${modulesRoot} must hold exactly one kernel release, it holds ${JSON.stringify(releases)}`);
  const release = releases[0];
  const dir = `${arch}/modules/${release}`;

  const files = [];
  const data = new Map();
  for (const abs of walk(stage).sort(byName)) {
    const rel = path.relative(stage, abs).split(path.sep).join("/");
    const b = fs.readFileSync(abs);
    let role, owner;
    if (rel === `${arch}/vmlinuz`) { role = "kernel"; owner = kernelPkg; }
    else if (rel === `${arch}/systemd-boot.efi`) { role = "loader"; owner = loaderPkg; }
    else if (rel === `${arch}/busybox`) { role = "busybox"; owner = busyPkg; }
    else if (rel === `${dir}/modules.dep`) { role = "modules.dep"; owner = kernelPkg; }
    else if (rel === `${dir}/modules.alias`) { role = "modules.alias"; owner = kernelPkg; }
    else if (rel === `${dir}/modules.builtin`) { role = "modules.builtin"; owner = kernelPkg; }
    else if (rel.startsWith(`${dir}/kernel/`) && /\.ko(\.xz|\.gz)?$/.test(rel)) { role = "module"; owner = kernelPkg; }
    else if (rel.startsWith("licences/")) {
      role = "licence";
      const m = /^licences\/(.+)\.copyright$/.exec(rel);
      owner = m ? packages.find((x) => x.name === m[1])?.name : undefined;
      if (m && !owner) throw new Error(`${rel} names a package that pins.json does not list for ${debArch}`);
    } else throw new Error(`the stage holds ${rel}, which is not a file of a bundle`);
    files.push({ path: rel, size: b.length, sha256: sha256(b), role, ...(role === "licence" ? {} : { arch }), ...(owner ? { package: owner } : {}) });
    data.set(rel, b);
  }
  for (const need of [`${arch}/vmlinuz`, `${arch}/systemd-boot.efi`, `${arch}/busybox`]) if (!data.has(need)) throw new Error(`the stage has no ${need}`);
  if (!files.some((f) => f.role === "module")) throw new Error(`the stage has no module under ${dir}/kernel`);
  const has = (r) => data.has(`${dir}/${r}`);

  const repository = env.GITHUB_REPOSITORY ?? "johnhenry/oci-bootfile";
  const manifest = {
    schema: SCHEMA,
    version,
    createdAt: new Date(epoch * 1000).toISOString().replace(/\.\d+Z$/, "Z"),
    publisher: {
      repository,
      revision: env.GITHUB_SHA ?? "0".repeat(40),
      ...(env.GITHUB_RUN_ID ? { run: `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${repository}/actions/runs/${env.GITHUB_RUN_ID}` } : {}),
    },
    packages,
    arches: {
      [arch]: {
        kernel: `${arch}/vmlinuz`, loader: `${arch}/systemd-boot.efi`, busybox: `${arch}/busybox`,
        modules: { release, dir, ...(has("modules.dep") ? { dep: `${dir}/modules.dep` } : {}), ...(has("modules.alias") ? { alias: `${dir}/modules.alias` } : {}), ...(has("modules.builtin") ? { builtin: `${dir}/modules.builtin` } : {}) },
      },
    },
    files,
  };

  const oct = (n, w) => n.toString(8).padStart(w - 1, "0") + "\0";
  const header = (name, size) => {
    const h = Buffer.alloc(512);
    let n = name, prefix = "";
    if (Buffer.byteLength(n) > 100) {
      const i = n.lastIndexOf("/", 155);
      if (i < 1 || Buffer.byteLength(n.slice(i + 1)) > 100) throw new Error(`name too long for ustar: ${name}`);
      prefix = n.slice(0, i); n = n.slice(i + 1);
    }
    h.write(n, 0); h.write(oct(0o644, 8), 100); h.write(oct(0, 8), 108); h.write(oct(0, 8), 116); h.write(oct(size, 12), 124); h.write(oct(epoch, 12), 136);
    h.write("        ", 148); h.write("0", 156); h.write("ustar\0" + "00", 257); h.write(prefix, 345);
    let sum = 0;
    for (const x of h) sum += x;
    h.write(oct(sum, 7) + " ", 148, "latin1");
    return h;
  };
  const parts = [];
  const members = [["manifest.json", Buffer.from(JSON.stringify(manifest, null, 1) + "\n")], ...[...data].sort((a, b) => byName(a[0], b[0]))];
  for (const [name, b] of members) parts.push(header(name, b.length), b, Buffer.alloc((512 - (b.length % 512)) % 512));
  parts.push(Buffer.alloc(1024));
  return { manifest, tar: Buffer.concat(parts) };
}

function main() {
  const args = process.argv.slice(2);
  const arg = (k) => { const i = args.indexOf(`--${k}`); return i < 0 ? undefined : args[i + 1]; };
  for (const k of ["arch", "stage", "pins", "version", "out"]) if (!arg(k)) { console.error(`make-bundle: --${k} is required`); process.exit(2); }
  const pins = JSON.parse(fs.readFileSync(arg("pins"), "utf8"));
  const { manifest, tar } = makeBundle({ arch: arg("arch"), stage: arg("stage"), pins, version: arg("version"), env: process.env });
  fs.mkdirSync(path.dirname(arg("out")), { recursive: true });
  fs.writeFileSync(arg("out"), tar);
  console.log(`${arg("out")}: ${manifest.files.length} files, ${tar.length} bytes, sha256 ${sha256(tar)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
