#!/usr/bin/env bash
# Download the Debian packages bundle/pins.json names for one architecture from the snapshot, check each against its sha256 (a mismatch stops everything), and unpack each with dpkg-deb -x
# into <output dir>/<package name>/.
# usage: scripts/fetch-pins.sh <amd64|arm64> <output dir>
set -euo pipefail
arch=${1:?amd64 or arm64}
out=${2:?output dir}
here=$(cd "$(dirname "$0")" && pwd)
pins="$here/../bundle/pins.json"
snapshot=$(jq -r .snapshot "$pins")
mkdir -p "$out/debs"
count=0
while IFS=$'\t' read -r name version path sha; do
  deb="$out/debs/$(basename "$path")"
  if [ ! -f "$deb" ]; then
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$deb.part" "https://snapshot.debian.org/archive/debian/$snapshot/$path"
    mv "$deb.part" "$deb"
  fi
  echo "$sha  $deb" | sha256sum -c -
  dpkg-deb -x "$deb" "$out/$name"
  echo "fetched $name $version ($arch) sha256 $sha"
  count=$((count + 1))
done < <(jq -r --arg a "$arch" '.packages[$a][] | [.name, .version, .path, .sha256] | @tsv' "$pins")
[ "$count" -gt 0 ] || { echo "pins.json has no packages for $arch"; exit 1; }
