// The target machines and the checks that a file supplied for one really is for it. Nothing here runs anything: a kernel, a boot loader and an init helper are bytes, and
// the header of each says what it was built for. A wrong file is refused in words here, because the alternative is a disk that does nothing and says nothing at power on.
import { BootfileError } from "./errors.ts";

export type BootArch = "x86_64" | "aarch64";

export interface ArchInfo {
  /** The OCI architecture name of images that run on it. */
  oci: string;
  /** The file name the UEFI firmware runs by default from a removable disk (UEFI specification 3.5.1.1). */
  efiName: string;
  /** The `Machine` field of a PE file for it. */
  peMachine: number;
  /** The `e_machine` of an ELF file for it. */
  elfMachine: number;
  words: string;
}

export const ARCHES: Readonly<Record<BootArch, ArchInfo>> = {
  x86_64: { oci: "amd64", efiName: "BOOTX64.EFI", peMachine: 0x8664, elfMachine: 62, words: "x86-64" },
  aarch64: { oci: "arm64", efiName: "BOOTAA64.EFI", peMachine: 0xaa64, elfMachine: 183, words: "arm64 (aarch64)" },
};

/** The target for an image's `architecture` field ("amd64", "arm64" and the common other spellings), or undefined for one this version does not boot. */
export function archOfImage(architecture: string | undefined): BootArch | undefined {
  if (!architecture) return undefined;
  const n = architecture.toLowerCase();
  return n === "amd64" || n === "x86_64" || n === "x86-64" ? "x86_64" : n === "arm64" || n === "aarch64" ? "aarch64" : undefined;
}

const u16 = (b: Uint8Array, at: number): number => b[at]! | (b[at + 1]! << 8);
const u32 = (b: Uint8Array, at: number): number => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;

/**
 * Check that `b` is a PE/COFF file (the format UEFI runs: a boot loader, or a Linux kernel built with the EFI stub) for `arch`. An x86-64 `bzImage` and an arm64 `Image`
 * both start with a PE header when the kernel was built with CONFIG_EFI_STUB. A compressed kernel (`Image.gz`) or a plain `vmlinux` ELF does not, and firmware cannot run it.
 */
export function checkEfiBinary(b: Uint8Array, arch: BootArch, what: string): void {
  const info = ARCHES[arch];
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) {
    throw new BootfileError("kernel_compressed", `${what} is gzip data. Firmware runs a PE file, not a compressed one: give the kernel as built, a bzImage (x86-64) or Image (arm64) with the EFI stub, or an uncompressed copy of it.`);
  }
  if (b.length >= 4 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) {
    throw new BootfileError("kernel_not_efi", `${what} is an ELF file (a vmlinux?). UEFI firmware runs PE files: give the kernel image built with CONFIG_EFI_STUB (the bzImage on x86-64, the Image on arm64).`);
  }
  if (b.length < 0x40 || b[0] !== 0x4d || b[1] !== 0x5a) {
    throw new BootfileError("kernel_not_efi", `${what} does not start with the "MZ" of a PE file, so firmware cannot run it. A Linux kernel needs CONFIG_EFI_STUB for that.`);
  }
  const pe = u32(b, 0x3c);
  if (pe + 6 > b.length || b[pe] !== 0x50 || b[pe + 1] !== 0x45 || b[pe + 2] !== 0 || b[pe + 3] !== 0) {
    throw new BootfileError("kernel_not_efi", `${what} starts with "MZ" but has no PE header where it points (offset ${pe}); it is not a file firmware can run.`);
  }
  const machine = u16(b, pe + 4);
  if (machine !== info.peMachine) {
    throw new BootfileError("arch_mismatch", `${what} is built for machine type 0x${machine.toString(16)} but the target is ${info.words} (0x${info.peMachine.toString(16)}). Give the file for the machine the disk will boot.`);
  }
}

/** Check that `b` is a statically linked 64-bit little-endian ELF executable for `arch` (it is run as `/.bootfile/busybox` with nothing else of its own on the disk). */
export function checkStaticElf(b: Uint8Array, arch: BootArch, what: string): void {
  const info = ARCHES[arch];
  if (b.length < 64 || b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46) {
    throw new BootfileError("helper_not_elf", `${what} is not an ELF executable.`);
  }
  if (b[4] !== 2 || b[5] !== 1) throw new BootfileError("helper_not_elf", `${what} is not a 64-bit little-endian ELF file, which both targets use.`);
  const machine = u16(b, 18);
  if (machine !== info.elfMachine) {
    throw new BootfileError("arch_mismatch", `${what} is built for ELF machine ${machine} but the target is ${info.words} (${info.elfMachine}). Give the static build for that architecture.`);
  }
  // program headers: a PT_INTERP means a dynamic loader, which the image may not have at that path
  const phoff = u32(b, 32) + u32(b, 36) * 0x100000000;
  const phentsize = u16(b, 54);
  const phnum = u16(b, 56);
  for (let i = 0; i < phnum; i++) {
    const at = phoff + i * phentsize;
    if (at + 4 > b.length) throw new BootfileError("helper_not_elf", `${what} has a damaged program header table.`);
    if (u32(b, at) === 3) {
      throw new BootfileError("helper_not_static", `${what} is dynamically linked (it names a program interpreter). It runs from a disk with nothing else on it but the image, so it must be a static build (for busybox: busybox-static, or built with CONFIG_STATIC).`);
    }
  }
}
