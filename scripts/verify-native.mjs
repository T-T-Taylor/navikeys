#!/usr/bin/env node
/**
 * Check the native dependencies before trusting a deploy.
 *
 * navio-blsct fails loudly at runtime if its compiled binary does not match
 * the host (glibc, CPU, Node ABI). better-sqlite3 fails the same way, and the
 * SDK may use its own nested copy. This script loads each binding and does a
 * tiny operation, without touching any project database or wallet.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import process from 'node:process';

const require = createRequire(import.meta.url);
const checks = [];

function check(name, fn) {
  const started = process.hrtime.bigint();
  try {
    const detail = fn();
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    checks.push({ name, ok: true, detail, ms });
  } catch (error) {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    checks.push({
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      ms,
    });
  }
}

async function checkAsync(name, fn) {
  const started = process.hrtime.bigint();
  try {
    const detail = await fn();
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    checks.push({ name, ok: true, detail, ms });
  } catch (error) {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    checks.push({
      name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      ms,
    });
  }
}

check('better-sqlite3', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    const row = db.prepare('SELECT sqlite_version() AS version').get();
    return `SQLite ${row.version}`;
  } finally {
    db.close();
  }
});

check('@nav-io/navio-blsct', () => {
  const blsct = require('@nav-io/navio-blsct');
  if (!blsct?.DoublePublicKey) throw new Error('DoublePublicKey is missing');
  if (!blsct?.PublicKey) throw new Error('PublicKey is missing');
  if (!blsct?.Scalar) throw new Error('Scalar is missing');
  return 'DoublePublicKey, PublicKey, Scalar loaded';
});

check('navio-sdk sqlite', () => {
  // navio-sdk may carry its own better-sqlite3 copy. Resolve from the SDK so
  // this catches a missing nested binding, not just the root package.
  const sdkRequire = createRequire(require.resolve('navio-sdk'));
  const Database = sdkRequire('better-sqlite3');
  const db = new Database(':memory:');
  try {
    const row = db.prepare('SELECT sqlite_version() AS version').get();
    return `SQLite ${row.version} (SDK copy)`;
  } finally {
    db.close();
  }
});

check('navio-sdk bundled sqlite', () => {
  // The SDK bundles better-sqlite3 and its bindings lookup starts at the
  // working directory. postinstall links the addon here.
  const binding = resolve(
    process.cwd(),
    'build',
    'Release',
    'better_sqlite3.node',
  );
  if (!existsSync(binding)) {
    throw new Error(
      `${binding} is missing; run npm install (postinstall links it)`,
    );
  }
  process.dlopen({ exports: {} }, binding);
  return 'working-directory binding loads';
});

await checkAsync('navio-sdk', async () => {
  const { KeyManager } = require('navio-sdk');
  if (!KeyManager) throw new Error('KeyManager is missing');
  const manager = new KeyManager();
  // navio-sdk 0.5+ defaults to navio-core's derivation, which requires a
  // 24-word mnemonic (12-word phrases only work with derivation 'legacy').
  const mnemonic = manager.generateNewMnemonic(256);
  if (typeof mnemonic !== 'string' || mnemonic.split(' ').length !== 24) {
    throw new Error('mnemonic generation failed');
  }
  manager.setHDSeedFromMnemonic(mnemonic);
  const auditKey = manager.getAuditKeyHex();
  if (!/^[0-9a-f]{160}$/i.test(auditKey)) {
    throw new Error('audit key derivation failed');
  }
  const address = manager.getSubAddressBech32m(
    { account: 0, address: 0 },
    'mainnet',
  );
  if (!address.startsWith('nav1')) {
    throw new Error(`unexpected mainnet address: ${address.slice(0, 12)}`);
  }
  return 'mnemonic, audit key, and subaddress derived';
});

const node = process.version;
console.log(`Node ${node} on ${process.platform}/${process.arch}`);
console.log('');

let failed = 0;
for (const item of checks) {
  const mark = item.ok ? 'ok  ' : 'FAIL';
  console.log(`${mark} ${item.name.padEnd(24)} ${item.ms.toFixed(1)} ms`);
  console.log(`     ${item.detail}`);
  if (!item.ok) failed += 1;
}

console.log('');
if (failed > 0) {
  console.error(`${failed} native check(s) failed. Do not deploy this build.`);
  process.exit(1);
}
console.log('All native checks passed.');
