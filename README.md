# oci-bootfile

Writes a raw, bootable UEFI disk image from the files of an OCI image, a Linux kernel and a boot loader. You flash the file to a USB stick or a disk with your own tool, and the machine that boots from it runs the image's command, entirely from RAM.

Status: the writers are unit tested, and a CI job boots the disks they make in QEMU with OVMF (x86-64) and AAVMF (arm64). Nothing has been tried on real hardware. It is not published to npm yet.

## Quick start

```sh
# Node 22.18 or newer. Not on npm yet: clone the repository.
git clone https://github.com/johnhenry/oci-bootfile && cd oci-bootfile
skopeo copy docker://docker.io/library/alpine:3.23 oci:alpine-oci:3.23   # or: docker save alpine:3.23 -o alpine.tar
# you supply: a kernel with the EFI stub, systemd-boot's EFI binary, a static busybox (see "What the boot job fetches")
node src/node/cli.ts alpine-oci --kernel vmlinuz --loader systemd-bootx64.efi --busybox busybox \
  --console ttyS0,115200 --command '["sh","-c","echo hello from $(uname -m)"]' -o disk.img
dd if=disk.img of=/dev/rdiskN bs=4m          # your own flashing tool; double-check the device
```

`node src/node/cli.ts --help` lists every option. The input can be an OCI image layout directory or a tar archive from `docker save`, `podman save` or an OCI archive; a layout with several platforms needs `--arch`.

From code (the core modules have no Node API and no DOM, so they run in a page too):

```ts
import { createBootDisk } from "./src/index.ts";
import { readImage } from "./src/node/index.ts";        // Node only: reads a layout or an archive into a walk of files
const img = await readImage("alpine-oci");
const disk = await createBootDisk({ image: { architecture: img.architecture, config: img.config, files: img.files }, kernel, loader, busybox });
disk.size;       // bytes, known before the first byte is written
disk.plan;       // files on the partition, command line, sizes, notes
disk.stream();   // ReadableStream<Uint8Array>; call again for another copy
await img.close();
```

The writer's input is a flat, ordered walk of files (path, kind, mode, uid, gid, mtime, link target, device numbers, and a way to read the bytes) plus the image configuration fields it uses (`entrypoint`, `cmd`, `env`, `workingDir`, `user`). `src/node/` is one way to produce that walk from an OCI image; anything else can produce it too.

## The disk

```
LBA 0          protective MBR
LBA 1          GPT header                              512-byte sectors only
LBA 2..33      partition entry array
LBA 2048..     one EFI System Partition, FAT32 (FAT16 below about 33 MiB), whole MiB, label BOOTFILE
last sector    backup GPT header (backup entry array just before it)

ESP, method "loader" (the default)
  EFI/BOOT/BOOTX64.EFI  (BOOTAA64.EFI on arm64)   the boot loader you supply (systemd-boot)
  loader/loader.conf                              default entry, timeout 0, editor off
  loader/entries/bootfile.conf                    title, linux /vmlinuz, initrd /initrd.img, options <command line>
  vmlinuz                                         the kernel you supply
  initrd.img                                      the root file system: newc cpio of the image's files, gzip compressed

initramfs, besides the image's files
  /.bootfile/busybox  /.bootfile/sh  /.bootfile/init  /.bootfile/udhcpc.script   the helper (busybox supplied; the scripts are generated)
  /init -> .bootfile/init        only if the image has no /init of its own
  /dev/console /dev/null, /proc /sys /run /etc /tmp   only where the image has none
```

The output is deterministic: the same inputs give the same bytes (GUIDs and the volume id are derived from the content). The size is known before the first byte, so the disk streams to a file without being held in memory; the initramfs is produced twice (once to measure it, once to write it).

## What runs at power on

The kernel runs `/.bootfile/init`, a generated script run by the supplied busybox. It mounts `/proc`, `/sys`, `/dev` (devtmpfs) and a few more, sets the host name, brings up loopback, asks for an address with DHCP on the first network interface if there is one, enters the image's `WorkingDir`, and runs `Entrypoint` then `Cmd` with the image's `Env` (plus `PATH`, `HOME`, `TERM`, `HOSTNAME` where the image sets none). Every word is single-quoted, and the program is started as `env -i 'KEY=value' ... 'program' 'arg' ...`, so no value is ever read as shell syntax. When the command ends, the script prints its status, offers a shell for 30 seconds (`--on-exit ask`, the default; `shell` and `poweroff` are the others) and powers off.

A `User` other than root is resolved when the disk is made, from the image's own `/etc/passwd` and `/etc/group`. At power on the script adds one line for it to `/etc/passwd` and starts the command with busybox's `su -s /.bootfile/sh`, because Debian's `busybox-static` has no `chpst` or `setuidgid`. Supplementary groups are not applied.

With no busybox (`--busybox` omitted) the image's own program becomes the kernel's init process, with the command line `rdinit=<program> KEY=value ... -- args`. This works for a program that needs nothing set up. `/proc`, `/sys` and `/dev` are not mounted, there is no DHCP, no host name, no shell afterwards, no other user and no working directory (these are refused when the disk is made), and when the program exits the kernel panics ("Attempted to kill init"). `plan.notes` says so.

The default console is `console=ttyS0,115200 console=tty0` on x86-64 (`ttyAMA0` on arm64). The last one is where the script's own output goes, so on a machine with a serial console and no screen pass `--console ttyS0,115200`.

## Limits

- The machine runs from RAM. It needs memory for the compressed image, the unpacked image and a few hundred MiB more (`plan.ramHintBytes`). Nothing persists; a power cut loses what the command wrote.
- The kernel you supply must carry the machine's drivers. This version adds no kernel modules to the initramfs. Debian's generic and cloud kernels keep their network and storage drivers as modules (`CONFIG_E1000=m`, `CONFIG_VIRTIO_NET=m`, `CONFIG_VIRTIO_BLK=m`, `CONFIG_ATA_PIIX=m`, `CONFIG_SATA_AHCI=m`, `CONFIG_NVME_CORE=m`), so with those kernels the machine has no network. The init says so in words ("no network interface found ...") and carries on. The root is the initramfs in RAM, so no disk driver is needed after the loader.
- Secure Boot must be off, unless you supply a signed chain; nothing here signs anything.
- Flashing the file is your job (`dd`, balenaEtcher, ...). A web page cannot write a raw device.
- UEFI only; no BIOS boot. One architecture per disk (x86-64 or arm64), set by the files supplied; the image's architecture must match.
- 512-byte sectors only. A disk file flashed to a device with 4096-byte sectors will not be read as a GPT disk.
- The kernel must be a PE file (built with `CONFIG_EFI_STUB`); a gzip-compressed kernel or an ELF `vmlinux` is refused by its first bytes.
- Layers must be tar or tar+gzip (not zstd). A file of 4 GiB or more cannot go into the archive or onto the FAT volume; a disk over 8 GiB is refused unless raised.
- The command runs once: no restart policy, no health check, no second container, no volumes, no published ports.
- `--method stub` (the kernel itself as `BOOTX64.EFI`, no loader) is in the code but is not supported with a stock distribution kernel: see below. It is not covered by any claim here.

## What the boot job fetches

The `boot-x86_64` and `boot-aarch64` jobs in `.github/workflows/ci.yml` download these files from the Debian archive at a fixed snapshot (`https://snapshot.debian.org/archive/debian/20261125T000000Z/`), check each sha256, and unpack them with `dpkg-deb -x`. They are fetched by the job and never committed. The list is `ci/packages.tsv`.

| package | version | architecture | sha256 of the .deb | licence (from the package's copyright file) |
| --- | --- | --- | --- | --- |
| `linux-image-6.12.117+deb13-amd64-unsigned` | 6.12.117-1 | amd64 | `3b80d047f4d70d5f85d834f370b0e4b1bf689ee958c69018a570319b77f49301` | GPL-2.0 with the Linux syscall note |
| `linux-image-6.12.117+deb13-cloud-amd64-unsigned` | 6.12.117-1 | amd64 | `4113a615a1f1535ed4356ca03d428c74536b00f6ccb58e049a2ffd6a1cb3f1ad` | GPL-2.0 with the Linux syscall note |
| `systemd-boot-efi` | 257.13-1~deb13u1 | amd64 | `390ecdcef9bbb753f51bb6d8f696bdae2f1dbedde7239c49ccb2512f137a8933` | LGPL-2.1-or-later, with parts under GPL-2.0-or-later, MIT/Expat and CC0-1.0 |
| `busybox-static` | 1:1.37.0-6+b9 | amd64 | `598a3fd92bdafc34cd81196b2952ad36e910e47a4ecf162f8ce5e8e262598e53` | GPL-2.0 |
| `linux-image-6.12.117+deb13-arm64-unsigned` | 6.12.117-1 | arm64 | `cc5be026b4113d670d4355f719b7a0103297a36e59717e45a89d0fbd985af041` | GPL-2.0 with the Linux syscall note |
| `systemd-boot-efi` | 257.13-1~deb13u1 | arm64 | `0e4529d9a72b35c31f34151ef8a0df20f322cfef679f4f5439394e60505b91a2` | as above |
| `busybox-static` | 1:1.37.0-6+b9 | arm64 | `c833be48abfa16bc19c4966ec93e289ff1ce5d2f1476cad3a57bd105378cd15c` | GPL-2.0 |

The corresponding source of each is the Debian source package of the same version (`linux`, `systemd`, `busybox`) on snapshot.debian.org. A disk made with the kernel and busybox contains them, so whoever distributes such a disk takes on the licences above.

The test image is `alpine:3.23`, by digest `sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2` (the multi-architecture index), copied with `skopeo`. QEMU, OVMF, AAVMF and `skopeo` come from the runner's apt packages and are not pinned; the job records their versions in its summary.

## What the CI proves

`ci.yml` runs on every push and pull request (and by hand). The `check` job typechecks and runs the unit tests on Node 22 and 24. The boot jobs run on GitHub's hosted `ubuntu-latest` runners, boot the disks headless with `qemu-system-x86_64 -machine q35` and OVMF (or `qemu-system-aarch64 -machine virt -cpu cortex-a57` and AAVMF), read the serial console, and fail unless the expected lines appear. The serial logs are uploaded as artifacts.

| case | what is checked | result |
| --- | --- | --- |
| (a) loader method with busybox init (the default) | the image's command runs, printing `BOOTFILE-PROOF 3.23.8` from `/etc/alpine-release`, then the machine powers off and QEMU exits with status 0 | passes |
| (b) no helper, the image's program is the kernel's init | the program's output appears; `ls /proc` finds nothing (`proc-entries=0`) and `id -u` is 0; the kernel then panics with `Attempted to kill init`, as documented | passes (this is the documented limit, not a clean run) |
| (c) arguments and environment values with awkward characters (image read from a `docker save` archive) | 6 arguments and one environment value (spaces, both kinds of quote, `$`, backticks, `;`, a newline, a backslash, an empty argument, a leading dash, non-ASCII) printed as hex by the guest equal the expected hex | passes |
| (d) a non-root `User` and a `WorkingDir` | `uid=405 gid=100 pwd=/tmp/wd` | passes, through `su` (see above) |
| (e) DHCP with QEMU user networking | the expectation is taken from the kernel config: with `=y` the job expects an address from the guest, with `=m` or unset it expects the init's "no network interface found" message. Both Debian kernels have `CONFIG_VIRTIO_NET=m`, and `CONFIG_E1000=m` (generic) or unset (cloud) | the message is seen; DHCP itself is not demonstrated, because it needs a module |
| (f) method `stub` | with the Debian kernel, which has `# CONFIG_CMDLINE_BOOL is not set`, the firmware starts the kernel as `BOOTX64.EFI`; the kernel has no built-in command line and the firmware passes none, so there is no `initrd=` and no `console=`, and nothing appears on the serial console in 150 s | not supported with a stock distribution kernel. A kernel built with a built-in command line was not tried |
| (g) arm64 | the same as (a) on `-machine virt -cpu cortex-a57` with AAVMF and Debian's arm64 kernel (a PE `Image`): `BOOTFILE-PROOF-ARM64 aarch64 3.23.8`, then power off | passes (the job is marked experimental; it runs in software emulation) |

The job also checks the x86-64 disk from outside the library: `sgdisk -v` finds no problems in the GPT, `fsck.fat -n` finds none in the ESP, `mdir` lists it and `cpio -it` lists the initramfs. The unit tests check every byte written against independent readers in `test/helpers/readers.ts` that share no code with the writers, and on macOS also against `fsck_msdos`, `bsdtar` and `cpio`.

## What is not proved

- Real hardware. Only QEMU with OVMF and AAVMF was used. Another firmware may read the GPT or the FAT differently.
- Any kernel but Debian's 6.12.117 generic, cloud and arm64 builds, and any boot loader but systemd-boot 257.13.
- DHCP, and any driver that is a module (this version adds none).
- Secure Boot, 4Kn disks, a USB stick, an image with a supplementary group, a very large image, or an image whose program needs more than its own files and the busybox.
- That an image runs correctly: only the image's command line is started, with the files the image has.

## Development

```sh
npm install     # typescript and @types/node, for the typecheck only
npm run typecheck
npm test        # node --test with Node's built-in type stripping: no build step
```

`src/` (platform neutral): `cpio.ts` (newc archive), `fat.ts`, `gpt.ts`, `crc32.ts`, `sha256.ts`, `segments.ts` (the disk as a stream), `arch.ts`, `init.ts` (the script and the direct command line), `rootfs.ts` (the walk), `bootfile.ts` (assembly). `src/node/`: `tar.ts`, `layers.ts` (flattening: whiteouts, opaque directories, hard links, later layers win), `oci.ts` (layout and archive reading), `cli.ts`.

## Licence

MIT, see `LICENSE`.

## Not yet on npm

This package is marked private and has not been published.
