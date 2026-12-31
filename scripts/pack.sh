#!/usr/bin/env bash
# Builds the four packages and packs each into dist-packs/ with a stable name (core.tgz,
# revenuecat.tgz, nmi.tgz, paddle.tgz), so a project vendors them and depends on `file:` to each file.
# `bun pm pack` writes the core's real version where a package.json says `workspace:*`.
set -euo pipefail
cd "$(dirname "$0")/.."
out="$PWD/dist-packs"
rm -rf "$out"
mkdir -p "$out"
bun run build
for package in core revenuecat nmi paddle; do
  (cd "packages/$package" && bun pm pack --quiet --filename "$out/$package.tgz" >/dev/null)
done
ls -1 "$out"
