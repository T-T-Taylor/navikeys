#!/usr/bin/env tsx
/**
 * Create a fresh Navio wallet and print the pieces the shop needs.
 *
 * Run this on an offline or trusted machine. The mnemonic is the spending key:
 * keep it offline, never put it in the server environment. Copy only the audit
 * key (and the creation height) to the shop host.
 *
 *   tsx scripts/make-wallet.ts --height 123456 --out wallet-backup.json
 *
 * The audit key can see every payment to the wallet but cannot spend it.
 *
 * New wallets use the navio-core-compatible 'core' derivation and must have 24
 * words. Wallets created by navio-sdk 0.4.0 or earlier (navikeys v0.1.0) need
 * --derivation legacy when re-derived from their mnemonic; the server's
 * watch-only database is unaffected.
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import type { MnemonicDerivation } from 'navio-sdk';

// See src/services/navio.ts: the SDK's ESM bundle cannot load its bundled
// better-sqlite3 under Node's ESM loader; the CommonJS build works.
const require = createRequire(import.meta.url);
const { KeyManager } = require('navio-sdk') as typeof import('navio-sdk');

try {
  loadEnvFile();
} catch {
  // Optional .env; CLI flags and environment still work.
}

type Network = 'mainnet' | 'testnet' | 'signet' | 'regtest';

interface Options {
  height: number | null;
  network: Network;
  words: 12 | 15 | 18 | 21 | 24;
  derivation: MnemonicDerivation;
  out: string | null;
  force: boolean;
  mnemonicFile: string | null;
}

function usage(): never {
  console.error(
    [
      'Usage: tsx scripts/make-wallet.ts --height <block-height> [options]',
      '',
      'Options:',
      '  --height <n>          Chain tip when the wallet is created (required)',
      '  --network <name>      mainnet (default), testnet, signet, regtest',
      '  --words <24|21|18|15|12>  Mnemonic length for a new wallet (default 24)',
      '  --derivation <core|legacy>  Mnemonic derivation (default core)',
      '  --mnemonic-file <p>   Re-derive from an existing mnemonic file',
      '  --out <path>          Write a JSON wallet backup with mode 0600',
      '  --force               Overwrite --out if it exists',
      '',
      'New wallets use the navio-core-compatible core derivation and must be',
      '24 words. Wallets created by navio-sdk 0.4.0 or earlier (navikeys v0.1.0)',
      'need --derivation legacy when restored from their mnemonic.',
      '',
      'Environment: NAVIO_CREATION_HEIGHT is used when --height is omitted.',
      'The mnemonic is the spend key. Keep it offline.',
    ].join('\n'),
  );
  process.exit(2);
}

function parseOptions(argv: string[]): Options {
  const options: Options = {
    height: null,
    network: 'mainnet',
    words: 24,
    derivation: 'core',
    out: null,
    force: false,
    mnemonicFile: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) usage();
      index += 1;
      return value;
    };
    switch (arg) {
      case '--height': {
        const value = Number.parseInt(next(), 10);
        if (!Number.isSafeInteger(value) || value < 0) usage();
        options.height = value;
        break;
      }
      case '--network': {
        const value = next();
        if (!['mainnet', 'testnet', 'signet', 'regtest'].includes(value)) usage();
        options.network = value as Network;
        break;
      }
      case '--words': {
        const value = Number.parseInt(next(), 10);
        if (![12, 15, 18, 21, 24].includes(value)) usage();
        options.words = value as Options['words'];
        break;
      }
      case '--derivation': {
        const value = next();
        if (value !== 'core' && value !== 'legacy') usage();
        options.derivation = value;
        break;
      }
      case '--out':
        options.out = next();
        break;
      case '--mnemonic-file':
        options.mnemonicFile = next();
        break;
      case '--force':
        options.force = true;
        break;
      case '--help':
      case '-h':
        usage();
        break;
      default:
        console.error(`Unknown option: ${arg}`);
        usage();
    }
  }

  if (options.height === null) {
    const fromEnv = Number.parseInt(
      process.env.NAVIO_CREATION_HEIGHT ?? '',
      10,
    );
    if (Number.isSafeInteger(fromEnv) && fromEnv >= 0) {
      options.height = fromEnv;
    }
  }
  if (options.height === null || options.height <= 0) {
    console.error(
      'A positive --height is required. Use the chain tip at wallet creation.\n' +
        'Scanning from genesis is slow and can look like a stuck wallet.',
    );
    process.exit(2);
  }
  return options;
}

function readMnemonic(path: string): string {
  return readFileSync(resolve(path), 'utf8').trim();
}

const options = parseOptions(process.argv.slice(2));

let mnemonic: string;
let generated: boolean;
if (options.mnemonicFile) {
  mnemonic = readMnemonic(options.mnemonicFile);
  generated = false;
  if (!KeyManager.validateMnemonic(mnemonic)) {
    console.error('The mnemonic file does not contain a valid BIP39 mnemonic.');
    process.exit(1);
  }
} else {
  if (options.derivation === 'core' && options.words !== 24) {
    console.error(
      "New wallets with the 'core' derivation require 24 words (--words 24).\n" +
        "Use --derivation legacy only for old navio-sdk 0.4.0 wallets.",
    );
    process.exit(1);
  }
  const strengths = {
    12: 128,
    15: 160,
    18: 192,
    21: 224,
    24: 256,
  } as const;
  mnemonic = KeyManager.generateMnemonic(strengths[options.words]);
  generated = true;
}

const manager = new KeyManager();
try {
  manager.setHDSeedFromMnemonic(mnemonic, { derivation: options.derivation });
} catch (error) {
  console.error(
    `Could not derive a ${options.derivation} wallet from the mnemonic: ` +
      (error instanceof Error ? error.message : String(error)),
  );
  process.exit(1);
}
const auditKey = manager.getAuditKeyHex();
const address0 = manager.getSubAddressBech32m(
  { account: 0, address: 0 },
  options.network,
);

if (options.out) {
  const path = resolve(options.out);
  if (existsSync(path) && !options.force) {
    console.error(`${path} exists. Use --force to overwrite it.`);
    process.exit(1);
  }
  const payload = {
    warning:
      'This file contains the spending key. Keep it offline. Never copy it to the shop host.',
    createdAt: new Date().toISOString(),
    network: options.network,
    derivation: options.derivation,
    creationHeight: options.height,
    mnemonic,
    auditKey,
    address0,
  };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

const lines = [
  'Navio wallet created.',
  '',
  `Network:          ${options.network}`,
  `Derivation:       ${options.derivation}`,
  `Creation height:  ${options.height}`,
  `First address:    ${address0}`,
  '',
  'AUDIT KEY (put this in NAVIO_AUDIT_KEY on the shop host):',
  auditKey,
  '',
];

if (generated) {
  lines.push(
    'MNEMONIC (SPENDING KEY - keep offline, never put this on the shop host):',
    mnemonic,
    '',
  );
}

lines.push(
  'The audit key can see incoming payments to every subaddress, but it cannot spend.',
  'Back up the mnemonic, derivation and creation height together. Without',
  'all three, the wallet cannot be restored or swept.',
);

if (options.derivation === 'legacy') {
  lines.push(
    '',
    "This wallet uses the navio-sdk 0.4.0 'legacy' derivation. Pass",
    "--derivation legacy when re-deriving it with scripts/make-wallet.ts.",
    'navio-core cannot restore this phrase as a mnemonic; import the legacy',
    'master seed (KeyManager.getMasterSeedHex()) if using navio-core to sweep.',
  );
} else {
  lines.push(
    '',
    "This wallet uses navio-core's 'core' derivation; navio-core and",
    "navio-electrum can restore it from this mnemonic.",
  );
}

if (options.out) {
  lines.push('', `Wallet backup written to ${resolve(options.out)} (mode 0600).`);
}

console.log(lines.join('\n'));

if (!options.out) {
  console.error(
    '\nNo --out file was written. The mnemonic above exists only in this terminal.',
  );
}
