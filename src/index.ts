// oci-bootfile: a bootable UEFI disk image from the files of an OCI image, a kernel and a boot loader. This entry point is platform neutral (no Node API, no DOM):
// the same code runs in a page and under Node. Reading images from disk and the command line are in `./node/index.ts` and `./node/cli.ts`.
export { createBootDisk, normalizeVolume, DEFAULT_DATA_BYTES, MIN_DATA_BYTES, DEFAULT_MAX_DISK_BYTES, DEFAULT_TIMESTAMP } from "./bootfile.ts";
export type { BootDisk, BootfileImage, BootfileInput, BootfileOptions, DataOptions, ModuleOptions, BootfilePlan, BootMethod, Compression } from "./bootfile.ts";
export type { ImageConfig } from "./config.ts";
export { BootfileError } from "./errors.ts";
export { collectRootfs } from "./rootfs.ts";
export type { FileEntry, FileWalk, RootfsTree } from "./rootfs.ts";
export { planCpio, cpioChunks, cpioStream } from "./cpio.ts";
export type { CpioEntry, CpioPlan } from "./cpio.ts";
export { buildGpt, DATA_PARTITION_NAME, LINUX_DATA_TYPE_GUID } from "./gpt.ts";
export { planFat, chooseVolumeSectors, fatDir, fatFile } from "./fat.ts";
export { ARCHES, archOfImage } from "./arch.ts";
export type { BootArch } from "./arch.ts";
export { planModules, parseModules, loadOrder, moduleName, DEFAULT_NIC_MODULES, DEFAULT_STORAGE_MODULES } from "./modules.ts";
export type { ModulePlan, ModuleRequest, ModuleSource, ModuleTree } from "./modules.ts";
export { xzDecode, isXz } from "./xz.ts";
export { BUNDLE_SCHEMA, readBundle, parseBundleManifest, untarFiles, sha256Hex } from "./bundle.ts";
export type { Bundle, BundleArch, BundleFile, BundleFileRole, BundleManifest, BundlePackage, BundleParts } from "./bundle.ts";
export { depmod, readModinfo } from "./depmod.ts";
export type { DepmodOptions, DepmodResult, ModInfo, ModuleFile } from "./depmod.ts";
