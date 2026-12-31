#!/usr/bin/env bash
# The published packages always share one version, and the adapters need that version of the core.
#   bash scripts/version.sh set 0.2.0     writes it to every published package
#   bash scripts/version.sh check 0.2.0   fails when a package has another version
set -euo pipefail
cd "$(dirname "$0")/.."
MODE="${1:-}" VERSION="${2:-}" node -e '
const fs = require("node:fs");
const { MODE: mode, VERSION: version } = process.env;
if (!["set", "check"].includes(mode) || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("usage: version.sh set|check <major.minor.patch>");
  process.exit(2);
}
const core = "@devmonks/subscriptions-core";
for (const name of ["core", "paddle", "revenuecat"]) {
  const file = `packages/${name}/package.json`;
  const text = fs.readFileSync(file, "utf8");
  const pkg = JSON.parse(text);
  const peer = pkg.peerDependencies[core];
  if (mode === "check") {
    if (pkg.version !== version || (peer !== undefined && peer !== `^${version}`)) {
      console.error(`${file} is not at ${version}`);
      process.exitCode = 1;
    }
    continue;
  }
  let next = text.replace(`"version": "${pkg.version}"`, `"version": "${version}"`);
  if (peer !== undefined) next = next.replace(`"${core}": "${peer}"`, `"${core}": "^${version}"`);
  fs.writeFileSync(file, next);
}
'
