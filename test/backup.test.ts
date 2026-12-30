import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openDb } from '../src/db/index.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const script = fileURLToPath(
  new URL('../scripts/backup-db.ts', import.meta.url),
);

function runBackup(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', script, ...args],
    {
      cwd: projectRoot,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    },
  );
}

test('database backup is consistent, self-contained, and pruned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'navikeys-backup-'));
  try {
    const source = join(dir, 'navikeys.db');
    const outDir = join(dir, 'backups');
    const db = openDb(source);
    db.prepare(
      `INSERT INTO invoices (
        id, customer_ref, usd_cents, nav_sats, nav_usd_rate, buffer_bps,
        tax_bps, kind, subaddress_account, subaddress_index, address,
        status, quote_expires_at, payment_deadline, created_at, updated_at
      ) VALUES ('inv1', 'ref1', 1000, 100, 0.1, 800, 7.5, 'purchase',
        0, 0, 'addr', 'AWAITING', ?, ?, 1, 1)`,
    ).run(Date.now() + 60_000, Date.now() + 60_000);
    db.close();

    const first = runBackup(['--db', source, '--out-dir', outDir, '--keep', '2']);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /plaintext/);

    // Make the timestamp differ from the first run.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = runBackup(['--db', source, '--out-dir', outDir, '--keep', '2']);
    assert.equal(second.status, 0, second.stderr);

    // A third run with the encryption path enabled (stubbed age binary).
    const fakeBin = join(dir, 'bin');
    const recipient = join(dir, 'recipient.txt');
    mkdirSync(fakeBin);
    writeFileSync(
      join(fakeBin, 'age'),
      [
        '#!/bin/sh',
        'while [ $# -gt 0 ]; do case "$1" in -r) shift 2;; -o) out="$2"; shift 2;; *) in="$1"; shift;; esac; done',
        'cp "$in" "$out"',
        '',
      ].join('\n'),
    );
    chmodSync(join(fakeBin, 'age'), 0o755);
    writeFileSync(recipient, 'age1testrecipient\n');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const third = runBackup(
      ['--db', source, '--out-dir', outDir, '--keep', '2', '--require-encryption'],
      {
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        BACKUP_AGE_RECIPIENT_FILE: recipient,
      },
    );
    assert.equal(third.status, 0, third.stderr);
    assert.match(third.stderr, /age-encrypted/);

    const files = readdirSync(outDir).sort();
    assert.equal(files.length, 2, `expected retention of 2, got ${files}`);
    assert.ok(files.some((name) => name.endsWith('.db.age')));

    const latest = join(outDir, files.find((name) => name.endsWith('.db.age'))!);
    assert.equal(statSync(latest).mode & 0o777, 0o600);
    const copy = new Database(latest, { readonly: true });
    assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok');
    const row = copy.prepare('SELECT COUNT(*) AS count FROM invoices').get() as {
      count: number;
    };
    assert.equal(row.count, 1);
    copy.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backup fails before writing if the age recipient is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'navikeys-backup-'));
  try {
    const source = join(dir, 'navikeys.db');
    const outDir = join(dir, 'backups');
    const db = openDb(source);
    db.close();
    const result = runBackup(
      ['--db', source, '--out-dir', outDir],
      { BACKUP_AGE_RECIPIENT_FILE: join(dir, 'missing.txt') },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /backup failed/);
    const entries = (() => {
      try {
        return readdirSync(outDir);
      } catch {
        return [];
      }
    })();
    assert.deepEqual(entries, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('require-encryption rejects plaintext backups and fails closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'navikeys-backup-'));
  try {
    const source = join(dir, 'navikeys.db');
    const outDir = join(dir, 'backups');
    const db = openDb(source);
    db.close();

    const noRecipient = runBackup([
      '--db',
      source,
      '--out-dir',
      outDir,
      '--require-encryption',
    ], { BACKUP_AGE_RECIPIENT_FILE: '' });
    assert.notEqual(noRecipient.status, 0);
    assert.match(noRecipient.stderr, /Encryption is required/);
    const noRecipientEntries = (() => {
      try {
        return readdirSync(outDir);
      } catch {
        return [];
      }
    })();
    assert.deepEqual(noRecipientEntries, []);

    const fakeBin = join(dir, 'bin');
    const recipient = join(dir, 'recipient.txt');
    mkdirSync(fakeBin);
    writeFileSync(
      join(fakeBin, 'age'),
      ['#!/bin/sh', 'echo "age failed" >&2', 'exit 1', ''].join('\n'),
    );
    chmodSync(join(fakeBin, 'age'), 0o755);
    writeFileSync(recipient, 'age1testrecipient\n');
    const failed = runBackup(
      ['--db', source, '--out-dir', outDir, '--require-encryption'],
      {
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        BACKUP_AGE_RECIPIENT_FILE: recipient,
      },
    );
    assert.notEqual(failed.status, 0);
    const failedEntries = (() => {
      try {
        return readdirSync(outDir);
      } catch {
        return [];
      }
    })();
    assert.deepEqual(failedEntries, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
