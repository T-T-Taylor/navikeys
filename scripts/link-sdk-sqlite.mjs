#!/usr/bin/env node
/**
 * navio-sdk bundles better-sqlite3 instead of loading the installed package.
 * Its bundled `bindings()` lookup resolves from the process working directory,
 * so the native addon must exist at ./build/Release/better_sqlite3.node.
 *
 * The SDK's ESM bundle also fails to load that addon under Node's ESM loader
 * (`Dynamic require of "fs" is not supported`). The app and make-wallet load
 * the SDK's CommonJS bundle via createRequire instead.
 *
 * Copy the SDK's own native binary there after npm install. The binary is
 * platform/ABI-specific; do not copy this directory between hosts.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);

let sdkEntry;
try {
  sdkEntry = require.resolve('navio-sdk');
} catch {
  console.error('[navikeys] navio-sdk is not installed');
  process.exit(1);
}

const sdkRequire = createRequire(sdkEntry);
let sqliteEntry;
try {
  sqliteEntry = sdkRequire.resolve('better-sqlite3');
} catch {
  console.error('[navikeys] could not resolve the SDK copy of better-sqlite3');
  process.exit(1);
}

const packageRoot = resolve(dirname(sqliteEntry), '..');
const candidates = [
  join(packageRoot, 'build', 'Release', 'better_sqlite3.node'),
  join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}.node`),
  join(packageRoot, 'prebuilds', `linuxmusl-${process.arch}.node`),
];
const source = candidates.find((path) => existsSync(path));
if (!source) {
  console.error(
    '[navikeys] no native better-sqlite3 binary found for the SDK copy. ' +
      'Reinstall dependencies with install scripts enabled, or run ' +
      '`npm rebuild better-sqlite3`.',
  );
  process.exit(1);
}

const destinationDir = resolve(process.cwd(), 'build', 'Release');
const destination = join(destinationDir, 'better_sqlite3.node');
mkdirSync(destinationDir, { recursive: true });
copyFileSync(source, destination);
chmodSync(destination, 0o755);

console.log(`[navikeys] linked SDK SQLite binding -> ${destination}`);