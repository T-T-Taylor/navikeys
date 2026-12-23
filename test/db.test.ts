import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDb } from '../src/db/index.js';

test('migration adds tax_bps to a pre-tax database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'navikeys-db-'));
  const path = join(dir, 'legacy.db');
  try {
    let db = openDb(path);
    db.exec('ALTER TABLE invoices DROP COLUMN tax_bps');
    db.pragma('user_version = 2');
    db.close();

    db = openDb(path);
    const columns = db.pragma('table_info(invoices)') as Array<{
      name: string;
      dflt_value: string | null;
    }>;
    const taxColumn = columns.find((column) => column.name === 'tax_bps');
    assert.ok(taxColumn);
    assert.equal(taxColumn.dflt_value, '0');
    assert.equal(db.pragma('user_version', { simple: true }), 5);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration adds top-up columns to a pre-top-up database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'navikeys-db-'));
  const path = join(dir, 'legacy-topup.db');
  try {
    let db = openDb(path);
    db.exec('DROP INDEX IF EXISTS idx_invoices_one_open_topup');
    db.exec('DROP INDEX IF EXISTS idx_invoices_target_key');
    db.exec('ALTER TABLE invoices DROP COLUMN target_api_key_id');
    db.exec('ALTER TABLE invoices DROP COLUMN kind');
    db.pragma('user_version = 3');
    db.close();

    db = openDb(path);
    const columns = db.pragma('table_info(invoices)') as Array<{
      name: string;
      dflt_value: string | null;
    }>;
    const kindColumn = columns.find((column) => column.name === 'kind');
    const targetColumn = columns.find(
      (column) => column.name === 'target_api_key_id',
    );
    assert.ok(kindColumn);
    assert.equal(kindColumn.dflt_value, "'purchase'");
    assert.ok(targetColumn);
    assert.equal(targetColumn.dflt_value, null);
    assert.equal(db.pragma('user_version', { simple: true }), 5);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration adds payment orphan tracking, key locks, and one-open-top-up guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'navikeys-db-'));
  const path = join(dir, 'legacy-v4.db');
  try {
    let db = openDb(path);
    db.exec('DROP INDEX IF EXISTS idx_invoices_one_open_topup');
    db.exec('DROP TABLE IF EXISTS key_locks');
    db.exec('ALTER TABLE payments DROP COLUMN orphaned_at');
    db.exec('ALTER TABLE payments DROP COLUMN block_time');
    db.pragma('user_version = 4');
    db.close();

    db = openDb(path);
    const paymentColumns = db.pragma('table_info(payments)') as Array<{
      name: string;
    }>;
    assert.ok(paymentColumns.some((column) => column.name === 'orphaned_at'));
    assert.ok(paymentColumns.some((column) => column.name === 'block_time'));
    const lockTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'key_locks'",
      )
      .get();
    assert.ok(lockTable);
    const guardIndex = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_invoices_one_open_topup'",
      )
      .get();
    assert.ok(guardIndex);
    assert.equal(db.pragma('user_version', { simple: true }), 5);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
