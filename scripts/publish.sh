#!/usr/bin/env bash
# Publishes the files `bun run pack` made, the core first because the adapters need it.
# A version that is already on npm is skipped, so a release that stopped halfway can run again.
# Extra arguments go to `npm publish` (for example --dry-run).
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(node -p "require('./packages/core/package.json').version")"
for package in core paddle revenuecat; do
  name="@devmonks/subscriptions-$package"
  if [ "$(npm view "$name@$version" version 2>/dev/null || true)" = "$version" ]; then
    echo "$name@$version is already on npm"
    continue
  fi
  npm publish "./dist-packs/$package.tgz" --access public "$@"
done
