#!/usr/bin/env bash
# Reproduce a release build from a clean checkout and print hashes.
#
# Requires Node.js 24+, build tools for the native modules, and network access
# for `npm ci` (see README Requirements). Run from anywhere in the repo:
#
#   ./scripts/verify-release.sh
set -euo pipefail
cd "$(dirname "$0")/.."

node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt 24 ]; then
  echo "Node.js 24 or newer is required (found $(node --version))." >&2
  exit 1
fi

echo "Node $(node --version), npm $(npm --version)"
npm ci
npm run verify-native
npm run typecheck
npm test
npm run build

echo
echo "package-lock.json sha256: $(sha256sum package-lock.json | awk '{print $1}')"
echo "dist aggregate sha256: $(find dist -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')"
