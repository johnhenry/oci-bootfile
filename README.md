# oci-bootfile

Writes a raw, bootable UEFI disk image from the files of an OCI image, a Linux kernel and a boot loader. You flash the file to a USB stick or a disk with your own tool, and the machine that boots from it runs the image's command, entirely from RAM.

Status: the writers are unit tested, and a CI job boots the disks they make in QEMU with OVMF (x86-64) and AAVMF (arm64). Nothing has been tried on real hardware. It is not published to npm yet.

## Quick start

```sh
# Node 22.18 or newer. Not on npm yet: clone the repository.
git clone https://github.com/johnhenry/oci-bootfile && cd oci-bootfile
skopeo copy docker://docker.io/library/alpine:3.23 oci:alpine-oci:3.23   # or: docker save alpine:3.23 -o alpine.tar
# you supply: a kernel with the EFI stub, systemd-boot's EFI binary, a static busybox, and for a kernel whose drivers are modules, its module directory (see "What the boot job fetches")
node src/node/cli.ts alpine-oci --kernel vmlinuz --loader systemd-bootx64.efi --busybox busybox --modules /lib/modules/6.12.117+deb13-amd64 \
  --console ttyS0,115200 --command '["sh","-c","echo hello from $(uname -m)"]' -o disk.img
dd if=disk.img of=/dev/rdiskN bs=4m          # your own flashing tool; double-check the device
# add --data 256M --volume /var/lib/myapp to keep that directory across restarts (see "Data partition")
```

`node src/node/cli.ts --help` lists every option. The input can be an OCI image layout directory or a tar archive from `docker save`, `podman save` or an OCI archive; a layout with several platforms needs `--arch`.

From code (the core modules have no Node API and no DOM, so they run in a page too):

```ts
import { createBootDisk } from "./src/index.ts";
import { readImage, readModuleDir } from "./src/node/index.ts";   // Node only: reads a layout or an archive into a walk of files, and a module directory
const img = await readImage("alpine-oci");
const modules = await readModuleDir("/lib/modules/6.12.117+deb13-amd64");   // Node only; any object with `release`, `dep`, `alias`, `read(path)` does
const disk = await createBootDisk({ image: { architecture: img.architecture, config: img.config, files: img.files }, kernel, loader, busybox, modules });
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
next           only with a data partition: "Linux filesystem data", name bootfile-data, whole MiB, all zeros in the file
last sector    backup GPT header (backup entry array just before it)

ESP, method "loader" (the default)
  EFI/BOOT/BOOTX64.EFI  (BOOTAA64.EFI on arm64)   the boot loader you supply (systemd-boot)
  loader/loader.conf                              default entry, timeout 0, editor off
  loader/entries/bootfile.conf                    title, linux /vmlinuz, initrd /initrd.img, options <command line>
  vmlinuz                                         the kernel you supply
  initrd.img                                      the root file system: newc cpio of the image's files, gzip compressed

initramfs, besides the image's files
  /.bootfile/busybox  /.bootfile/sh  /.bootfile/init  /.bootfile/udhcpc.script   the helper (busybox supplied; the scripts are generated)
  /lib/modules/<release>/...     only with a module directory: the drivers asked for and what they need, unpacked, with modules.dep and modules.alias for them
  /sbin/modprobe -> busybox      likewise, so that the kernel's own requests for a module (a crypto algorithm, a file system) are answered
  /init -> .bootfile/init        only if the image has no /init of its own
  /dev/console /dev/null, /proc /sys /run /etc /tmp   only where the image has none
```

The output is deterministic: the same inputs give the same bytes (GUIDs and the volume id are derived from the content). The size is known before the first byte, so the disk streams to a file without being held in memory; the initramfs is produced twice (once to measure it, once to write it).

## What runs at power on

The kernel runs `/.bootfile/init`, a generated script run by the supplied busybox. It mounts `/proc`, `/sys`, `/dev` (devtmpfs) and a few more, sets the host name, brings up loopback, loads kernel modules (see below), asks for an address with DHCP on the first network interface if there is one (waiting up to five seconds for a card whose driver was just loaded), enters the image's `WorkingDir`, and runs `Entrypoint` then `Cmd` with the image's `Env` (plus `PATH`, `HOME`, `TERM`, `HOSTNAME` where the image sets none). Every word is single-quoted, and the program is started as `env -i 'KEY=value' ... 'program' 'arg' ...`, so no value is ever read as shell syntax. When the command ends, the script prints its status, offers a shell for 30 seconds (`--on-exit ask`, the default; `shell` and `poweroff` are the others) and powers off.

A `User` other than root is resolved when the disk is made, from the image's own `/etc/passwd` and `/etc/group`. At power on the script adds one line for it to `/etc/passwd` and starts the command with busybox's `su -s /.bootfile/sh`, because Debian's `busybox-static` has no `chpst` or `setuidgid`. Supplementary groups are not applied.

With no busybox (`--busybox` omitted) the image's own program becomes the kernel's init process, with the command line `rdinit=<program> KEY=value ... -- args`. This works for a program that needs nothing set up. `/proc`, `/sys` and `/dev` are not mounted, there is no DHCP, no host name, no shell afterwards, no other user and no working directory (these are refused when the disk is made), and when the program exits the kernel panics ("Attempted to kill init"). `plan.notes` says so.

The default console is `console=ttyS0,115200 console=tty0` on x86-64 (`ttyAMA0` on arm64). The last one is where the script's own output goes, so on a machine with a serial console and no screen pass `--console ttyS0,115200`.

## Kernel modules

A distribution kernel keeps most drivers as modules, and the machine's root is the initramfs, so without modules there is no network card (and no disk, for the data partition below). With a module directory (`--modules`, or `modules` in the input) the writer:

1. reads the dependency graph and the alias table, from either of two places. With a `modules.dep` in the directory (what `depmod` writes) it reads that, with `modules.alias` when present. Without one (Debian's `-unsigned` kernel packages ship the modules and `modules.builtin` but no `modules.dep`) it reads every module's own `.modinfo` section with the TypeScript depmod, described below. `modules.builtin` is read when present;
2. takes the modules you name (`--load-module`, loaded at once; `--autoload-module`, loaded when a device they serve is present) plus, unless `--no-default-modules`, a default set of network cards: `virtio_net e1000 e1000e igb igc ixgbe r8169`. A default the kernel does not have is only noted in `plan.notes`; a name you gave that it does not have is an error;
3. works out the dependencies itself from the lists in `modules.dep` (a module's dependencies first; nothing relies on the order of a line), and unpacks every file to a plain `.ko`: `.ko.xz` with a decoder in this package (`src/xz.ts`, LZMA2, about 300 lines, no dependency, checked against `xz` on all 4226 modules of Debian's 6.12.117 amd64 package), `.ko.gz` with the platform's `DecompressionStream`, `.ko` as it is. `.ko.zst` is refused in words (no zstd decoder here). Debian's kernels use xz (`CONFIG_MODULE_COMPRESS_XZ=y`); busybox's own `insmod` is never asked to decompress anything;
4. puts the files under `/lib/modules/<release>/` with a `modules.dep` and `modules.alias` that cover only those modules, and `/sbin/modprobe` as a link to busybox;
5. generates the init's loader: for each name a list of `insmod` calls in dependency order, and for the autoloaded ones a `case` over the `modalias` file of every device under `/sys/bus/*/devices` with the patterns from `modules.alias`. A module's file is loaded once. The scan is repeated up to six times, because loading a bus driver (a USB host controller) makes more devices appear. Only busybox `insmod` is used, so nothing depends on busybox's `modprobe` reading the indexes (that path, used by the kernel's own requests, is not exercised by CI).

### The TypeScript depmod

A page cannot run `depmod`, so `src/depmod.ts` does the part of it the writer needs, from the module files alone (`ModuleSource.files`, with `dep` left out). For each module, decompressed, it reads the ELF64 little-endian section headers and the `.modinfo` section (a minimal reader that looks at nothing else, for x86-64 and arm64 modules alike; a big-endian or 32-bit module is refused in words, and so is a file that is not ELF), and takes from it `depends=` (the dependency edges), `alias=` (the `alias <pattern> <module>` lines) and `name=` (noted when it differs from the file name; the file name is what counts, as for `modprobe`). `softdep=` is read and kept in the result but nothing uses it. The result is the same `ModuleTree` that `parseModules` builds from `modules.dep` and `modules.alias`, so planning, the initramfs and the init script are unchanged, and it also gives the text of `modules.dep` and `modules.alias` in `DepmodResult`. Dependencies are listed as `modules.dep` lists them: all the modules a module needs, directly or through others, nearest first.

- Built-in drivers: Debian ships `modules.builtin` in the kernel package. `depends=` names only loadable modules, so a built-in driver is never a dependency; a name in `modules.builtin` that is asked for with `--load-module` is not an error (it is noted: nothing to add), and a dependency that is neither in the directory nor built in is noted.
- Cost: every module has to be read and decompressed once to read its `.modinfo` (the files are read one at a time and only the `.modinfo` is kept): about 15 s for the 4226 modules of the amd64 kernel on a laptop with the decoder in `src/xz.ts`, then the modules that are used are read again.
- Difference from the real `depmod`: that one reads the symbol tables and links each module to the module that exports each symbol it uses; this one reads the list the kernel's build already wrote from the same symbols. The two should agree; `test/depmod-compare.test.ts` compares them on whole kernels (see "What the CI proves").

Soft dependencies (`modules.softdep`), module parameters and firmware files are not read. Aliases with characters the generated shell `case` could not carry safely are left out and noted. Size: with the 15 modules of the generic amd64 kernel in the CI case the initramfs of the alpine image grows from about 8 MiB to 15 MiB unpacked (6 MiB gzip).

## Data partition

By default nothing survives a power cycle: the system and everything the command writes live in RAM. With `--data <size>` (`options.data`) the disk gets a second partition, and the paths the image declares as volumes (`Volumes` in its configuration) plus any named with `--volume <path>` (`options.data.volumes`) are kept on it.

What is written: a GPT entry of type `0FC63DAF-8483-4772-8E79-3D69D8477DE4` (Linux filesystem data) named `bootfile-data`, right after the ESP, a whole number of MiB, **all zeros**. Size: `--data 64M`, default 256 MiB, at least 16 MiB, rounded up to a whole MiB; the disk file is that much bigger (the zeros are streamed like the rest, never held in memory, and the size is known before the first byte). The total is still limited by `maxDiskBytes` (8 GiB unless raised).

What the init does (`/.bootfile/init`, tested with a real shell in `test/data.test.ts` and booted in CI):

1. loads the disk and file system modules (see "Kernel modules": the storage defaults are `virtio_blk virtio_scsi nvme ahci ata_piix ata_generic sd_mod xhci_pci ehci_pci usb_storage uas`, loaded when their hardware is present, and `crc32c_generic`, `ext4`, `ext2` where the kernel has them) and finds the partition whose GPT name is `bootfile-data` in `/sys/class/block/*/uevent`, waiting up to `--data-wait` seconds (default 20; a USB stick appears late). `bootfile.data=<device>` on the kernel command line names it directly (it is the way out if two disks carry such a partition: otherwise the first in sysfs order is used);
2. **first boot**: mounting fails and the first MiB is all zeros, so `mke2fs -F -m 0 -b 4096 -L bootfile-data` (busybox's) makes an ext2 file system, which is then mounted. **Later boots**: the file system is there and is mounted as it is. If mounting fails and the partition is **not** empty, nothing is written ("NOT formatting it"): it may hold someone's data, or this kernel lacks the driver;
3. for each volume path, `<data>/volumes<path>` is created on first use as a copy of the image's own directory at that path (`cp -a`: owners, modes and symlinks kept; an empty directory when the image has none), through a scratch name and a rename, so a power cut during the copy leaves no half-seeded volume; then it is bind-mounted over the path. Later boots never copy again: what the application changed is what it finds. A volume that is a symbolic link or a file in the image is refused (that volume only);
4. when the data partition cannot be found or mounted the command is **not started** (it would write into RAM, believing it was keeping the data); `--data-optional` starts it anyway. When the command ends the volumes and the partition are unmounted before power off (best effort: a busy mount stays and is said).

**Why ext2 made by the init, and not the others.** The page that will call this library cannot run `mkfs`, so either the library writes a file system or the init makes one on first boot.
- *FAT written by the library* (the writer exists here): easiest to prove, but FAT has no owners, modes, symbolic links or hard links, names are case-insensitive, files stop at 4 GiB, and `chown` fails. A database image such as PostgreSQL or MySQL refuses to start on it (it wants its data directory owned by its user with mode 0700), and anything that creates a symlink or relies on file modes breaks. Fine for plain files only. Not implemented.
- *ext2 made by the init with busybox `mke2fs`* (chosen): real Unix semantics, nothing new to write in TypeScript, and busybox-static in Debian carries the applet (the library checks that the busybox it is given mentions `mke2fs`, and says so if not). Costs: no journal (a power cut during a write can leave the file system inconsistent, and no `fsck` is run at boot: the init syncs and unmounts at the end of the command, but a cut before that is not repaired); the formatting is done by the machine, at first boot, with whatever `mke2fs` options busybox supports (it made `dir_index filetype sparse_super`, 4 KiB blocks, one inode per 4 KiB); no label or UUID is fixed in the file.
- *ext4*: needs e2fsprogs' `mke2fs`, which busybox is not. (The kernel's ext4 driver is what mounts the ext2 file system on Debian kernels: `CONFIG_EXT4_USE_FOR_EXT2=y`, no separate ext2 driver exists there; the init mounts `-t ext2` and falls back to `-t ext4`.)
- *a small ext2 writer in TypeScript* (an empty file system with a root directory, no first-boot formatting and a fixed UUID): larger, not needed to prove the design; a possible later step.

**Moving the disk to another machine.** The data is found by the partition's name, not by a device node, so any machine whose kernel has the driver of the controller the disk sits on finds it again (CI boots one file through virtio, NVMe and AHCI). The file system carries no machine identity. A different CPU architecture cannot boot the same disk, so the question does not arise there. If the volume list of the disk is different from the one used before, new volumes start from the image's files and volumes no longer listed stay on the partition untouched.

**What is not kept, and re-flashing.** The system (kernel, boot loader, the image's files) is replaced every time the whole disk file is written: **flashing a new file to the stick erases the data partition too**, because it is part of the file (zeros). Keeping the data across an update of the system needs a mode that writes only the system partition and leaves the data partition alone; it is not in this version (it needs the system partition to keep a fixed size and place, and the GPT to be rewritten with the same data entry). Do not rely on writing only the first part of a new file over an old stick: nothing here makes or tests that.

Other limits: only one data partition; no encryption, quotas or resizing (a bigger stick does not grow it); volumes are seeded from the image only once; ownership is by numeric id (the same as in the image).

## The kernel bundle

Making a disk takes a kernel, a boot loader, a static busybox and, for a distribution kernel, a module directory. A **bundle** is one archive per architecture that holds all four, prepared once by `.github/workflows/publish-bundle.yml` and described by a manifest that lists every file with its checksum, so a program that wants them can take one checked archive instead of fetching four things from a distribution. The format is public and this repository has its reader (`src/bundle.ts`); `oci-bootfile --bundle bundle.tar` uses it.

**The archive** is an uncompressed `ustar` tar with `manifest.json` first, then the files sorted by path, owner 0, mode 0644, one fixed time (the snapshot's), so the same inputs give the same bytes:

```
manifest.json
<arch>/vmlinuz                                   the kernel with the EFI stub (an x86-64 bzImage, an arm64 Image)
<arch>/systemd-boot.efi                          systemd-boot (BOOTX64.EFI / BOOTAA64.EFI on the disk)
<arch>/busybox                                   a static busybox with mke2fs, insmod and udhcpc
<arch>/modules/<release>/kernel/**/*.ko          the module tree reduced to the network card set, the storage set and ext2/ext4 (below), as plain .ko
<arch>/modules/<release>/modules.dep             written by this repository's TypeScript depmod for the reduced tree
<arch>/modules/<release>/modules.alias           likewise
<arch>/modules/<release>/modules.builtin         the kernel package's own
licences/<package>.copyright                     each package's copyright file
licences/SOURCES.txt                             which Debian source package, version and snapshot directory each file's source is in
```

`<arch>` is `x86_64` or `aarch64`. A published archive serves one architecture; the reader accepts one that serves both.

**The manifest** is JSON with the schema `oci-bootfile.bundle/1`; a reader refuses any other name ("a newer bundle needs a newer reader"):

| field | meaning |
| --- | --- |
| `schema` | `"oci-bootfile.bundle/1"` |
| `version` | the bundle's own version (`2026.12.1`) |
| `createdAt` | ISO 8601 UTC; the time of the package snapshot, not of the run, so a rebuild is byte for byte the same |
| `publisher` | `repository`, `revision` (the commit) and `run` (the workflow run's URL) that made it |
| `packages[]` | the Debian packages the files came from: `name`, `version`, `arch`, `source` and `sourceVersion` (the source package, for the licence obligations), `licence` (SPDX), `origin` (the snapshot URL) and `sha256` of the `.deb` |
| `arches.<arch>` | `kernel`, `loader`, `busybox` (paths), and `modules`: `release`, `dir`, and `dep`, `alias`, `builtin` (paths, each optional) |
| `files[]` | every file of the archive but `manifest.json`: `path`, `size`, `sha256` (lower case hex), `role` (`kernel`, `loader`, `busybox`, `module`, `modules.dep`, `modules.alias`, `modules.builtin`, `licence`), `arch`, and the `package` it came from (a file with neither a package nor a `licence` is refused) |

**What the reader (`readBundle`) checks, in this order:** the archive's own sha256 against a pin, when one is given (the OCI layer digest); that the archive is a plain tar of regular files (no link, no device, no `..`, no repeated name, nothing cut short); that `manifest.json` is there and valid; that **every listed file is there with the listed size and sha256**; and that **no file is there that the manifest does not list**. Each refusal has a code (`bundle_digest`, `bundle_archive`, `bundle_manifest`, `bundle_missing_file`, `bundle_size`, `bundle_checksum`, `bundle_unlisted_file`) and a sentence. `test/bundle.test.ts` exercises each.

**What is in the module tree.** The modules named by `DEFAULT_NIC_MODULES` (`virtio_net e1000 e1000e igb igc ixgbe r8169`) and `DEFAULT_STORAGE_MODULES` (`virtio_blk virtio_scsi nvme ahci ata_piix ata_generic sd_mod xhci_pci ehci_pci usb_storage uas`) in `src/modules.ts` (the one place the lists are written) and `crc32c_generic ext2 ext4`, with everything they depend on, decompressed to plain `.ko` (so a consumer needs no xz decoder). A name the kernel builds in, or does not have, is left out and listed in the job's summary.

**Where the bytes come from.** `bundle/pins.json`: a Debian snapshot (`snapshot.debian.org`, 20261125T000000Z), and per architecture the kernel image, `systemd-boot-efi` and `busybox-static` with exact versions and the sha256 of each `.deb`. They are the same files and checksums the boot jobs of `ci.yml` use (`ci/packages.tsv`; `test/pins.test.ts` fails if the two differ). A different kernel is a change to `pins.json`, a new bundle and a new boot run.

**The pipeline** (`publish-bundle.yml`; the scripts are `scripts/fetch-pins.sh`, `stage-bundle.ts`, `compare-depmod.ts`, `make-bundle.mjs`, `check-bundle.ts`), per architecture, on GitHub's hosted runners: fetch the pinned `.deb`s and check each sha256; take the kernel (it must be a PE/EFI-stub file for the architecture: not gzip, not an ELF `vmlinux`), the loader (a PE file for the architecture) and busybox (a static ELF for the architecture that names `mke2fs`, `insmod` and `udhcpc`; on x86-64 it is also run with `--list`); reduce the module tree; write `modules.dep` and `modules.alias` with the TypeScript depmod and compare them with `depmod -b` run on the same reduced tree (the same modules, the same dependency sets, the same alias lines); copy the licences; make the archive twice and compare the bytes; read it with `scripts/check-bundle.ts` (this repository's reader); then, in a second job, make a disk from the archive with `oci-bootfile --bundle` and an `alpine` image and boot it in QEMU (OVMF on x86-64, AAVMF on arm64): the network card gets a DHCP lease and the guest fetches a random token from a web server on the runner; the data partition is made on first boot and holds a file across a restart of the same disk file. On x86-64 the same disk is also started with an `e1000` card and through NVMe.

**Publishing.** A run by hand on `main` with `publish` true, or a tag `bundle-v<version>`, after the boot jobs pass: `oras` (version and checksum pinned in the workflow) pushes each archive as an OCI artifact to `ghcr.io/johnhenry/oci-bootfile-bundle:<version>-<arch>` (artifact type `application/vnd.johnhenry.bootfile-bundle.v1`, one layer of type `application/vnd.johnhenry.bootfile-bundle.v1.tar` that is the archive itself), the job reads the registry's manifest back and compares the layer's digest and size with the file's, and a release `bundle-v<version>` carries both archives and `SHA256SUMS`. The job's summary prints each archive's digest and size. A version is published once. **The bundle is not signed**: its integrity is the manifest's checksums and, for a consumer that pins it, the digest of the archive.

**What the bundle workflow has shown** (the pull request's run 47264815315; each line is a step that fails the job if it does not hold): the x86-64 archive is 27,681,792 bytes with 51 files (41 modules) and the arm64 one 49,118,720 bytes with 53 files (43 modules); each was built twice with identical bytes; the TypeScript depmod's `modules.dep` and `modules.alias` for the reduced tree matched `depmod -b` (41 of 41 and 43 of 43 modules with the same dependency sets, 1255 of 1255 alias lines each, no difference); each archive was read by `scripts/check-bundle.ts`; and a disk made from each with `--bundle` booted in QEMU, twice, with `virtio_net` and `virtio_blk` loaded from the bundle's modules, a DHCP lease (`10.0.2.15`), a token fetched from the runner, the data partition made on the first boot and the token read back on the second; on x86-64 also with an `e1000` card and through NVMe. The unit tests (`test/bundle.test.ts`, `test/make-bundle.test.ts`, `test/cli-bundle.test.ts`, `test/pins.test.ts`) cover the reader's refusals, the archive writer and the flag.

**Not shown.** Real hardware; any kernel but Debian's 6.12.117; that the bundle's other drivers (e1000e, igb, igc, ixgbe, r8169, the USB and SCSI ones) work on a machine that has them; a signature (there is none); that a consumer other than this repository's reader accepts the archive.

## Limits

- The machine runs from RAM. It needs memory for the compressed image, the unpacked image and a few hundred MiB more (`plan.ramHintBytes`). Nothing persists unless a data partition is asked for (see above); a power cut loses what the command wrote to RAM.
- The kernel you supply must carry the machine's drivers, built in or as modules from a module directory you also supply (see "Kernel modules"). Without one, Debian's kernels (`CONFIG_E1000=m`, `CONFIG_VIRTIO_NET=m`, ...) leave the machine with no network; the init says so in words ("no network interface found ...") and carries on. The default network card modules are only proved on QEMU's virtio-net and e1000; the others (e1000e, igb, igc, ixgbe, r8169) are loaded by the same mechanism but no machine in CI has them. Network cards that need firmware files (some r8169 and ixgbe revisions) get none: the firmware is not copied. The root is the initramfs in RAM, so no disk driver is needed after the loader.
- Secure Boot must be off, unless you supply a signed chain; nothing here signs anything.
- Flashing the file is your job (`dd`, balenaEtcher, ...). A web page cannot write a raw device.
- UEFI only; no BIOS boot. One architecture per disk (x86-64 or arm64), set by the files supplied; the image's architecture must match.
- 512-byte sectors only. A disk file flashed to a device with 4096-byte sectors will not be read as a GPT disk.
- The kernel must be a PE file (built with `CONFIG_EFI_STUB`); a gzip-compressed kernel or an ELF `vmlinux` is refused by its first bytes.
- Layers must be tar or tar+gzip (not zstd). A file of 4 GiB or more cannot go into the archive or onto the FAT volume; a disk over 8 GiB is refused unless raised.
- The command runs once: no restart policy, no health check, no second container, no published ports. Volumes only with the data partition.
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

The test image is `alpine:3.23`, by digest `sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2` (the multi-architecture index), copied with `skopeo`. QEMU, OVMF, AAVMF, `skopeo` and `kmod` (for `depmod`) come from the runner's apt packages and are not pinned; the job records their versions in its summary.

## What the CI proves

`ci.yml` runs on every push and pull request (and by hand). The `check` job typechecks and runs the unit tests on Node 22 and 24. The boot jobs run on GitHub's hosted `ubuntu-latest` runners, boot the disks headless with `qemu-system-x86_64 -machine q35` and OVMF (or `qemu-system-aarch64 -machine virt -cpu cortex-a57` and AAVMF), read the serial console, and fail unless the expected lines appear. The serial logs are uploaded as artifacts.

| case | what is checked | result |
| --- | --- | --- |
| (a) loader method with busybox init (the default) | the image's command runs, printing `BOOTFILE-PROOF 3.23.8` from `/etc/alpine-release`, then the machine powers off and QEMU exits with status 0 | passes |
| (b) no helper, the image's program is the kernel's init | the program's output appears; `ls /proc` finds nothing (`proc-entries=0`) and `id -u` is 0; the kernel then panics with `Attempted to kill init`, as documented | passes (this is the documented limit, not a clean run) |
| (c) arguments and environment values with awkward characters (image read from a `docker save` archive) | 6 arguments and one environment value (spaces, both kinds of quote, `$`, backticks, `;`, a newline, a backslash, an empty argument, a leading dash, non-ASCII) printed as hex by the guest equal the expected hex | passes |
| (d) a non-root `User` and a `WorkingDir` | `uid=405 gid=100 pwd=/tmp/wd` | passes, through `su` (see above) |
| (e) kernel modules, DHCP and a fetch, with QEMU user networking (`-nic user,model=...`) | the generic kernel's module directory is left as the package ships it, with no `modules.dep` (the disk is built with `--modules` and the TypeScript depmod works out the graph and aliases: the build's plan must say so, and the job fails if it does not); the cloud kernel's directory gets `modules.dep` from `depmod -b`; a tiny HTTP server on the runner serves a random token; the guest must print a lease line, `inet 10.0.2.15`, `nameserver 10.0.2.3` and the token it fetched with `wget` from `10.0.2.2:8000` (the host as the guest sees it). Four boots: generic kernel with `virtio-net-pci` and with `e1000`, cloud kernel with `virtio-net-pci`; and the cloud kernel with `e1000`, which has no such driver at all and must say "no network interface found" | passes: `[bootfile] loaded module virtio_net.ko` (or `e1000.ko`), `[bootfile] lease: address 10.0.2.15 on eth0, router 10.0.2.2, dns 10.0.2.3`, `BOOTFILE-NET-FETCH <token>` |
| (f) method `stub` | with the Debian kernel, which has `# CONFIG_CMDLINE_BOOL is not set`, the firmware starts the kernel as `BOOTX64.EFI`; the kernel has no built-in command line and the firmware passes none, so there is no `initrd=` and no `console=`, and nothing appears on the serial console in 150 s | not supported with a stock distribution kernel. A kernel built with a built-in command line was not tried |
| (g) arm64 | the same as (a) on `-machine virt -cpu cortex-a57` with AAVMF and Debian's arm64 kernel (a PE `Image`): `BOOTFILE-PROOF-ARM64 aarch64 3.23.8`, then power off | passes (the job is marked experimental; it runs in software emulation) |
| (h) data partition, x86-64 | one disk (`--data 64M --volume /var/lib/bootdata --volume /etc/apk`, a command that writes a random token on first run and prints it when it finds it): boot 1 makes the file system and the guest writes the token; the file system is then checked from outside (`e2fsck -fn`, `dumpe2fs`, `debugfs cat` of the token); boot 2 is **the same file** and must print the token and not format; boots 3 attach the same file as **NVMe** and as **AHCI** and must print it again; then a disk whose data partition was overwritten with other bytes must not be formatted and must not start the command; and a disk built without a module directory must not find the partition and must not start the command | passes: `data partition /dev/vda2 is empty: making an ext2 file system on it (first boot)`, `/dev/vda2 /var/lib/bootdata ext2 rw,relatime`, `BOOTFILE-DATA-READ <token>` after the restart (and as `/dev/nvme0n1p2`, `/dev/sda2`), `NOT formatting it (it is not empty)`, `none found (waited 4s` |
| (g2) arm64 with modules | as (e) with `-nic user,model=virtio-net-pci` on the arm64 machine | passes: lease `10.0.2.15 on eth0` and the fetched token |
| (g3) arm64, data partition | as the first two boots of (h) on `-machine virt` | passes: first boot formats, the restart prints the token |
| (i) the TypeScript depmod against `depmod -b` (the `depmod-compare` job; no boot) | `depmod -b` is run on a copy of each unpacked Debian 6.12.117 module tree (amd64 generic, amd64 cloud, arm64); the TypeScript depmod reads every module of the tree (decoded with `src/xz.ts`) and its graph and aliases are compared with depmod's `modules.dep` and `modules.alias`, module by module and line by line (`test/depmod-compare.test.ts`) | passes: amd64 generic 4230 modules, all 4230 with the same dependency set as depmod's (3290 also in the same order; 3120 have dependencies, 11172 edges), 27459 of 27459 alias lines matched, 0 missing, 0 extra; arm64 4351 modules, 4351 the same (3572 in the same order), 30159 of 30159 alias lines; cloud amd64 1138 modules, 1138 the same (939 in the same order), 2793 of 2793 alias lines. Totals: 9719 modules, 60411 alias lines, no difference. Run 47216516398 |

Cases (e) and (h) on the generic amd64 kernel use the TypeScript depmod (no `modules.dep` exists for it); a failing guess of the graph would show as a missing module or an unbooted case, and both passed.

The job also checks the x86-64 disk from outside the library: `sgdisk -v` finds no problems in the GPT, `fsck.fat -n` finds none in the ESP, `mdir` lists it and `cpio -it` lists the initramfs. The unit tests check every byte written against independent readers in `test/helpers/readers.ts` that share no code with the writers, and on macOS also against `fsck_msdos`, `bsdtar` and `cpio`.

## What is not proved

- Real hardware. Only QEMU with OVMF and AAVMF was used. Another firmware may read the GPT or the FAT differently.
- Any kernel but Debian's 6.12.117 generic, cloud and arm64 builds, and any boot loader but systemd-boot 257.13.
- Real disks and USB sticks for the data partition (only QEMU's virtio, NVMe and AHCI devices were used; the USB and other controller modules in the default set are untested), a data partition larger than 64 MiB, a power cut during a write (ext2 has no journal and nothing here runs `fsck`), a database or any real application on the volume, an image whose own `Volumes` are used (CI names the paths with `--volume`; reading `Volumes` is only unit tested), and keeping the data across a re-flash.
- The TypeScript depmod on any kernel but Debian's 6.12.117 (three trees were compared); its dependency lists agree with depmod's as sets, not always in the same order (about one module in five lists the same modules in another order, which nothing here depends on); `softdep=` is read and not used; a module compressed with zstd is refused; a module tree that has to be read (every module decoded once) takes about 15 s for 4230 modules on a laptop and was not timed in a browser.
- Network cards other than QEMU's virtio-net and e1000 (the other default modules are untested), a card that needs firmware, a USB network adapter, Wi-Fi.
- Secure Boot, 4Kn disks, a USB stick, an image with a supplementary group, a very large image, or an image whose program needs more than its own files and the busybox.
- That an image runs correctly: only the image's command line is started, with the files the image has.

## Development

```sh
npm install     # typescript and @types/node, for the typecheck only
npm run typecheck
npm test        # node --test with Node's built-in type stripping: no build step
```

Tests that need a temporary directory make it with `tempDir()` (`test/helpers/fixtures.ts`), which records it and removes it when the test file ends, passed or failed (an earlier version relied on each test removing its own, and left about 335 MB behind per run). `test/tempdir.test.ts` runs a test file that forgets its directory, and one that fails after making it, under a `TMPDIR` of their own and checks that nothing is left; the `check` job of `ci.yml` runs the whole suite under a fresh `TMPDIR` and fails if it is not empty afterwards.

`src/` (platform neutral): `cpio.ts` (newc archive), `xz.ts` (xz/LZMA2 decoder), `modules.ts` (kernel module selection), `fat.ts`, `gpt.ts`, `crc32.ts`, `sha256.ts`, `segments.ts` (the disk as a stream), `arch.ts`, `init.ts` (the script and the direct command line), `rootfs.ts` (the walk), `bootfile.ts` (assembly). `src/node/`: `modules.ts` (a module directory on disk), `tar.ts`, `layers.ts` (flattening: whiteouts, opaque directories, hard links, later layers win), `oci.ts` (layout and archive reading), `cli.ts`.

## Licence

MIT, see `LICENSE`.

## Not yet on npm

This package is marked private and has not been published.
