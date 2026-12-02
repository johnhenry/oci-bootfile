#!/usr/bin/env bash
# Boot a disk image headless and write the serial console to a log.
# usage: ci/qemu-boot.sh <x86_64|aarch64> <disk.img> <log> <timeout seconds> [extra qemu arguments...]
# Exit status: that of qemu (0 when the guest powered itself off), 124 when the timeout was hit.
set -uo pipefail
arch=${1:?arch}; disk=${2:?disk}; log=${3:?log}; limit=${4:?timeout}; shift 4
vars=$(mktemp)
accel=tcg
if [ -w /dev/kvm ]; then accel=kvm:tcg; fi
if [ "$arch" = x86_64 ]; then
  code=/usr/share/OVMF/OVMF_CODE_4M.fd; tmpl=/usr/share/OVMF/OVMF_VARS_4M.fd
  [ -f "$code" ] || { code=/usr/share/OVMF/OVMF_CODE.fd; tmpl=/usr/share/OVMF/OVMF_VARS.fd; }
  cp "$tmpl" "$vars"
  set -x
  timeout --signal=KILL "$limit" qemu-system-x86_64 -machine "q35,accel=$accel" -cpu max -m 1024 -nographic -serial mon:stdio \
    -drive if=pflash,format=raw,readonly=on,file="$code" -drive if=pflash,format=raw,file="$vars" \
    -drive format=raw,file="$disk",if=virtio "$@" < /dev/null > "$log" 2>&1
else
  code=/usr/share/AAVMF/AAVMF_CODE.fd; tmpl=/usr/share/AAVMF/AAVMF_VARS.fd
  cp "$tmpl" "$vars"
  # the firmware images are 64 MiB flash devices
  truncate -s 64M "$vars"
  cp "$code" "$vars.code"; truncate -s 64M "$vars.code"
  set -x
  timeout --signal=KILL "$limit" qemu-system-aarch64 -machine "virt,accel=$accel" -cpu cortex-a57 -m 1024 -nographic -serial mon:stdio \
    -drive if=pflash,format=raw,readonly=on,file="$vars.code" -drive if=pflash,format=raw,file="$vars" \
    -drive format=raw,file="$disk",if=virtio "$@" < /dev/null > "$log" 2>&1
fi
rc=$?
set +x
echo "qemu exit status: $rc" | tee -a "$log"
exit $rc
