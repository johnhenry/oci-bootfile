#!/usr/bin/env bash
# Download the pinned Debian packages for one architecture, check each against its sha256, and unpack them with dpkg-deb -x.
# usage: ci/fetch-packages.sh <amd64|arm64> <output dir>
# The packages are fetched by the boot job and never committed. Each package's copyright file is kept next to its files.
set -euo pipefail
arch=${1:?arch}
out=${2:?output dir}
here=$(cd "$(dirname "$0")" && pwd)
snapshot=$(awk -F'\t' '$1=="SNAPSHOT"{print $2}' "$here/packages.tsv")
mkdir -p "$out/debs"
while IFS=$'\t' read -r a pkg ver path sha; do
  [ "$a" = "$arch" ] || continue
  deb="$out/debs/$(basename "$path")"
  if [ ! -f "$deb" ]; then
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$deb.part" "https://snapshot.debian.org/archive/debian/$snapshot/$path"
    mv "$deb.part" "$deb"
  fi
  echo "$sha  $deb" | sha256sum -c -
  dpkg-deb -x "$deb" "$out/$pkg"
  echo "fetched $pkg $ver ($arch) sha256 $sha"
  copyright=$(find "$out/$pkg/usr/share/doc" -name copyright | head -1)
  [ -z "$copyright" ] || echo "  licence file: ${copyright#"$out/"} ($(grep -c '^License:' "$copyright" || true) License stanzas)"
done < <(grep -v '^#' "$here/packages.tsv")
