#!/usr/bin/env tsx
/**
 * Create a consistent online backup of the navikeys SQLite database.
 *
 * Uses SQLite's online backup API, verifies the copy, and optionally encrypts
 * it with age before deleting the plaintext copy. Safe to run while the
 * server is up.
 *
 *   tsx scripts/backup-db.ts --out-dir /var/backups/navikeys [options]
 *
 * Options:
 *   --db <path>                  Source DB (default: DB_PATH)
 *   --out-dir <dir>              Destination directory (default: ./backups)
 *   --keep <n>                   Keep the newest n backups (default: 14)
 *   --age-recipient-file <path>  Encrypt with age to this recipient
 *                                (default: BACKUP_AGE_RECIPIENT_FILE)
 *   --require-encryption         Fail closed unless the backup is encrypted
 *                                and delete plaintext on encryption failure
 *
 * The age recipient file contains the public key from `age-keygen` (or any
 * age recipient string such as `age1...`). The matching private key must be
 * kept offline; the server only needs the public key.
 */

import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';

try {
  loadEnvFile();
} catch {
  // Optional .env; environment variables still work.
}

interface Options {
  db: string | null;
  outDir: string;
  keep: number;
  ageRecipientFile: string | null;
  requireEncryption: boolean;
}

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(
    [
      'Usage: tsx scripts/backup-db.ts [options]',
      '',
      '  --db <path>                  Source database (default: DB_PATH)',
      '  --out-dir <dir>              Destination directory (default: ./backups)',
      '  --keep <n>                   Keep the newest n backups (default: 14)',
      '  --age-recipient-file <path>  Encrypt with age (default: BACKUP_AGE_RECIPIENT_FILE)',
      '  --require-encryption         Fail unless the backup is age-encrypted',
    ].join('\n'),
  );
  process.exit(2);
}

function parseOptions(argv: string[]): Options {
  const options: Options = {
    db: null,
    outDir: './backups',
    keep: 14,
    ageRecipientFile: process.env.BACKUP_AGE_RECIPIENT_FILE?.trim() || null,
    requireEncryption: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) usage(`Missing value for ${arg}`);
      index += 1;
      return value;
    };
    switch (arg) {
      case '--db':
        options.db = next();
        break;
      case '--out-dir':
        options.outDir = next();
        break;
      case '--keep': {
        const value = Number.parseInt(next(), 10);
        if (!Number.isInteger(value) || value < 1) {
          usage('--keep must be a positive integer');
        }
        options.keep = value;
        break;
      }
      case '--age-recipient-file':
        options.ageRecipientFile = next();
        break;
      case '--require-encryption':
        options.requireEncryption = true;
        break;
      case '--help':
      case '-h':
        usage();
        break;
      default:
        usage(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function encryptWithAge(
  input: string,
  output: string,
  recipient: string,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('age', ['-r', recipient, '-o', output, input], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      reject(new Error(`Failed to start age: ${error.message}`));
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        reject(
          new Error(`age exited with code ${code}: ${stderr.trim() || 'no output'}`),
        );
      }
    });
  });
}

function timestamp(date = new Date()): string {
  return date
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, '')
    .replace('T', '-');
}

async function main(): Promise<void> {
  process.umask(0o077);
  const options = parseOptions(process.argv.slice(2));
  const source = options.db ?? process.env.DB_PATH?.trim();
  if (!source) usage('No source database: set DB_PATH or pass --db');
  if (!existsSync(source)) {
    throw new Error(`Database not found: ${source}`);
  }

  let recipient: string | null = null;
  if (options.ageRecipientFile) {
    recipient = readFileSync(options.ageRecipientFile, 'utf8').trim();
    if (!recipient) {
      throw new Error(
        `Age recipient file is empty: ${options.ageRecipientFile}`,
      );
    }
  }
  if (options.requireEncryption && !recipient) {
    throw new Error(
      'Encryption is required but no age recipient file is configured',
    );
  }

  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const base = `navikeys-${timestamp()}`;
  const plainPath = join(outDir, `${base}.db`);

  const db = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await db.backup(plainPath);
  } finally {
    db.close();
  }
  chmodSync(plainPath, 0o600);

  // Convert the copy out of WAL mode so the backup is one self-contained file,
  // then verify it before it leaves the machine.
  const check = new Database(plainPath, { fileMustExist: true });
  let integrity: unknown;
  let invoiceTable: { count: number } | undefined;
  try {
    check.pragma('journal_mode = DELETE');
    integrity = check.pragma('integrity_check', { simple: true });
    invoiceTable = check
      .prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'invoices'",
      )
      .get() as { count: number };
  } finally {
    check.close();
  }
  if (integrity !== 'ok' || invoiceTable?.count !== 1) {
    for (const suffix of ['', '-wal', '-shm']) {
      const path = `${plainPath}${suffix}`;
      if (existsSync(path)) unlinkSync(path);
    }
    throw new Error(
      `Backup verification failed (integrity=${String(integrity)}, invoices table=${invoiceTable?.count ?? 0})`,
    );
  }

  let finalPath = plainPath;
  let encrypted = false;
  if (recipient) {
    const encPath = `${plainPath}.age`;
    try {
      await encryptWithAge(plainPath, encPath, recipient);
    } catch (error) {
      if (existsSync(encPath)) unlinkSync(encPath);
      if (options.requireEncryption && existsSync(plainPath)) {
        unlinkSync(plainPath);
      }
      throw error;
    }
    chmodSync(encPath, 0o600);
    unlinkSync(plainPath);
    finalPath = encPath;
    encrypted = true;
  }

  // Count both plaintext and encrypted backups toward the same retention.
  const pattern = /^navikeys-\d{8}-\d{6}\.db(?:\.age)?$/;
  const old = readdirSync(outDir)
    .filter((name) => pattern.test(name))
    .sort()
    .reverse();
  for (const name of old.slice(options.keep)) {
    unlinkSync(join(outDir, name));
  }

  const size = statSync(finalPath).size;
  console.error(
    `backup written: ${finalPath} (${size} bytes, ${encrypted ? 'age-encrypted' : 'plaintext'})`,
  );
}

main().catch((error) => {
  console.error(
    `backup failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
