#!/usr/bin/env node
// oci-bootfile <image layout or archive> --kernel <file> [--loader <file>] [--busybox <file>] [--arch x86_64|aarch64] -o disk.img
import { createWriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createBootDisk } from "../bootfile.ts";
import type { BootfileOptions } from "../bootfile.ts";
import type { BootArch } from "../arch.ts";
import { ARCHES } from "../arch.ts";
import { readBundle } from "../bundle.ts";
import { BootfileError } from "../errors.ts";
import { readModuleDir } from "./modules.ts";
import { readImage } from "./oci.ts";

const HELP = `oci-bootfile: write a bootable UEFI disk image from an OCI image, a kernel and a boot loader.

usage: oci-bootfile <image> --kernel <file> -o <disk.img> [options]

  <image>              an OCI image layout directory, or a tar archive from docker save, podman save or an OCI archive
  --bundle <file>      a kernel bundle (the archive the publish-bundle workflow makes): its kernel, boot loader, busybox and module directory are used, after every file has been
                       checked against the bundle's manifest. Instead of --kernel, --loader, --busybox and --modules (the architecture is the bundle's, or --arch for a bundle that has both)
  --bundle-sha256 <hex>  the sha256 the bundle file must have (for example the OCI layer digest it was published with)
  --kernel <file>      Linux kernel built with the EFI stub (required without --bundle)
  --loader <file>      systemd-boot EFI binary for the target (required for --method loader, the default)
  --busybox <file>     static busybox for the target; without it the image's program is the init process
  --modules <dir>      the kernel's module directory (/lib/modules/<release>, with modules.dep): its drivers go into the initramfs
  --load-module <name>      load this module at start (repeatable; needs --modules)
  --autoload-module <name>  load this module when its hardware is present (repeatable; needs --modules)
  --no-default-modules      do not add the default network card modules
  --data <size>        add a data partition of this size (256M, 1G, bytes): the volumes below survive a restart on it. It is formatted (ext2) on first boot
                       and needs --busybox; with a kernel whose drivers are modules it needs --modules too. Default 256M when only --volume is given
  --volume <path>      keep this path on the data partition (repeatable), besides the image's own volumes
  --no-image-volumes   do not use the volumes the image declares
  --data-optional      start the command even when the data partition cannot be used (default: it is not started)
  --data-wait <s>      seconds to wait for the data partition to appear (default 20)
  --arch <arch>        x86_64 or aarch64 (default: the image's architecture)
  -o, --output <file>  where to write the disk image (required)

  --method <m>         loader (default) or stub
  --console <value>    a console= value for the kernel command line, e.g. ttyS0,115200 (repeatable; the last is /dev/console)
  --command <json>     run this command (a JSON array of strings) instead of the image's Entrypoint and Cmd
  --env KEY=value      add an environment variable (repeatable; replaces the image's value of that name)
  --user <user>        run as this user (uid, uid:gid, name or name:group) instead of the image's
  --workdir <dir>      working directory instead of the image's
  --hostname <name>    the machine's host name
  --network <mode>     dhcp (default) or none
  --on-exit <action>   ask (default), shell or poweroff: what to do when the command ends
  --extra-cmdline <s>  more words for the kernel command line
  --compression <c>    gzip (default) or none
  --plan               print the plan (files, sizes, command line, notes) as JSON on standard error
  -h, --help           this text
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      bundle: { type: "string" }, "bundle-sha256": { type: "string" },
      kernel: { type: "string" }, loader: { type: "string" }, busybox: { type: "string" }, arch: { type: "string" }, output: { type: "string", short: "o" },
      method: { type: "string" }, console: { type: "string", multiple: true }, command: { type: "string" }, env: { type: "string", multiple: true }, user: { type: "string" },
      workdir: { type: "string" }, hostname: { type: "string" }, network: { type: "string" }, "on-exit": { type: "string" }, "extra-cmdline": { type: "string" },
      modules: { type: "string" }, "load-module": { type: "string", multiple: true }, "autoload-module": { type: "string", multiple: true }, "no-default-modules": { type: "boolean" },
      data: { type: "string" }, volume: { type: "string", multiple: true }, "no-image-volumes": { type: "boolean" }, "data-optional": { type: "boolean" }, "data-wait": { type: "string" },
      compression: { type: "string" }, plan: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) { process.stdout.write(HELP); return; }
  const fail = (msg: string): never => { throw new BootfileError("usage", `${msg}\n\n${HELP}`); };
  if (positionals.length !== 1) fail("give exactly one image (a layout directory or an archive).");
  if (!values.kernel && !values.bundle) fail("--kernel (or --bundle) is required.");
  if (values.bundle && (values.kernel || values.loader || values.busybox || values.modules)) fail("--bundle brings its own kernel, loader, busybox and modules: do not give --kernel, --loader, --busybox or --modules with it.");
  if (values["bundle-sha256"] && !values.bundle) fail("--bundle-sha256 needs --bundle.");
  if (!values.output) fail("-o/--output is required.");
  const oneOf = <T extends string>(name: string, v: string | undefined, allowed: readonly T[]): T | undefined => {
    if (v === undefined) return undefined;
    if (!(allowed as readonly string[]).includes(v)) fail(`--${name} must be one of: ${allowed.join(", ")}.`);
    return v as T;
  };
  let arch = oneOf<BootArch>("arch", values.arch, ["x86_64", "aarch64"]);
  const bundle = values.bundle ? await readBundle(new Uint8Array(await readFile(values.bundle)), values["bundle-sha256"] ? { expectSha256: values["bundle-sha256"] } : {}) : undefined;
  if (bundle && !arch) {
    if (bundle.arches.length !== 1) fail(`the bundle serves ${bundle.arches.join(" and ")}: choose one with --arch.`);
    arch = bundle.arches[0];
  }
  const parts = bundle ? bundle.parts(arch!) : undefined;
  const options: BootfileOptions = {};
  if (arch) options.arch = arch;
  const method = oneOf("method", values.method, ["loader", "stub"] as const);
  if (method) options.method = method;
  const network = oneOf("network", values.network, ["dhcp", "none"] as const);
  if (network) options.network = network;
  const onExit = oneOf("on-exit", values["on-exit"], ["ask", "shell", "poweroff"] as const);
  if (onExit) options.onExit = onExit;
  const compression = oneOf("compression", values.compression, ["gzip", "none"] as const);
  if (compression) options.compression = compression;
  if (values.console?.length) options.consoles = values.console;
  if (values.hostname) options.hostname = values.hostname;
  if (values["extra-cmdline"]) options.extraCmdline = values["extra-cmdline"];
  if (values.command !== undefined) {
    let c: unknown;
    try { c = JSON.parse(values.command); } catch { c = undefined; }
    if (!Array.isArray(c) || c.length === 0 || !c.every((x) => typeof x === "string")) fail("--command must be a JSON array of strings, for example '[\"sh\",\"-c\",\"echo hi\"]'.");
    options.command = c as string[];
  }

  const sizeOf = (name: string, v: string): number => {
    const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?$/i.exec(v.trim());
    if (!m) return fail(`--${name} must be a size such as 256M, 1G or a number of bytes.`);
    return Math.round(Number(m[1]) * 1024 ** ["", "K", "M", "G", "T"].indexOf(m[2]!.toUpperCase()));
  };
  if (values.data !== undefined || values.volume?.length) {
    options.data = {
      ...(values.data ? { bytes: sizeOf("data", values.data) } : {}),
      ...(values.volume?.length ? { volumes: values.volume } : {}),
      ...(values["no-image-volumes"] ? { imageVolumes: false } : {}),
      ...(values["data-optional"] ? { required: false } : {}),
      ...(values["data-wait"] !== undefined ? { waitSeconds: Number(values["data-wait"]) } : {}),
    };
  }

  const read = async (p: string | undefined): Promise<Uint8Array | undefined> => (p === undefined ? undefined : new Uint8Array(await readFile(p)));
  const kernel = parts ? parts.kernel : (await read(values.kernel))!;
  const loader = parts ? parts.loader : await read(values.loader);
  const busybox = parts ? parts.busybox : await read(values.busybox);
  if (!values.modules && !parts && (values["load-module"]?.length || values["autoload-module"]?.length)) fail("--load-module and --autoload-module need --modules <dir>.");
  const modules = parts ? parts.modules : values.modules ? await readModuleDir(values.modules) : undefined;
  if (modules) options.modules = { ...(values["load-module"]?.length ? { load: values["load-module"] } : {}), ...(values["autoload-module"]?.length ? { autoload: values["autoload-module"] } : {}), defaults: !values["no-default-modules"] };

  const image = await readImage(positionals[0]!, arch ? { architecture: ARCHES[arch].oci } : {});
  try {
    const config = { ...image.config };
    if (values.env?.length) config.env = [...(config.env ?? []), ...values.env];
    if (values.user !== undefined) config.user = values.user;
    if (values.workdir !== undefined) config.workingDir = values.workdir;
    const disk = await createBootDisk({
      image: { architecture: image.architecture, config, id: image.id, name: image.name, files: image.files },
      kernel,
      ...(loader ? { loader } : {}),
      ...(busybox ? { busybox } : {}),
      ...(modules ? { modules } : {}),
      options,
    });
    if (values.plan) process.stderr.write(JSON.stringify(disk.plan, null, 2) + "\n");
    await pipeline(Readable.fromWeb(disk.stream() as import("node:stream/web").ReadableStream<Uint8Array>), createWriteStream(values.output!));
    process.stderr.write(`wrote ${values.output} (${disk.size} bytes, ${disk.plan.arch}, method ${disk.plan.method}, ${disk.plan.init === "helper" ? "init helper" : "no init helper"})\n`);
    for (const n of disk.plan.notes) process.stderr.write(`note: ${n}\n`);
  } finally {
    await image.close();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`oci-bootfile: ${e instanceof BootfileError ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exitCode = 1;
});
