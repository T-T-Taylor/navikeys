import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import type { ApiKeyRow, InvoiceRow } from '../types.js';

export type Db = Database.Database;

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  customer_ref TEXT NOT NULL UNIQUE,
  usd_cents INTEGER NOT NULL,
  nav_sats INTEGER NOT NULL,
  nav_usd_rate REAL NOT NULL,
  buffer_bps INTEGER NOT NULL,
  tax_bps REAL NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'purchase',
  target_api_key_id TEXT,
  subaddress_account INTEGER NOT NULL,
  subaddress_index INTEGER NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL,
  received_sats INTEGER NOT NULL DEFAULT 0,
  confirmations INTEGER NOT NULL DEFAULT 0,
  quote_expires_at INTEGER NOT NULL,
  payment_deadline INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  paid_at INTEGER,
  revealed_at INTEGER,
  issue_attempts INTEGER NOT NULL DEFAULT 0,
  issue_next_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  reissue_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (subaddress_account, subaddress_index)
);

CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_invoices_payment_deadline ON invoices(payment_deadline);
CREATE INDEX IF NOT EXISTS idx_invoices_target_key ON invoices(target_api_key_id);

CREATE TABLE IF NOT EXISTS payments (
  output_hash TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  tx_hash TEXT NOT NULL,
  amount_sats INTEGER NOT NULL,
  block_height INTEGER,
  confirmations INTEGER NOT NULL DEFAULT 0,
  seen_at INTEGER NOT NULL,
  block_time INTEGER,
  confirmed_at INTEGER,
  orphaned_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id) ON DELETE CASCADE,
  venice_key_id TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  usd_cap_cents INTEGER NOT NULL,
  key_prefix TEXT NOT NULL,
  secret_ciphertext TEXT,
  secret_iv TEXT,
  secret_tag TEXT,
  status TEXT NOT NULL,
  usage_usd REAL NOT NULL DEFAULT 0,
  last_synced_at INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revealed_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_api_keys_status ON api_keys(status);
CREATE INDEX IF NOT EXISTS idx_api_keys_expires ON api_keys(expires_at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id TEXT,
  type TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_invoice ON events(invoice_id);

CREATE TABLE IF NOT EXISTS price_quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  nav_usd REAL NOT NULL,
  fetched_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_price_quotes_fetched ON price_quotes(fetched_at);

CREATE TABLE IF NOT EXISTS blocks (
  height INTEGER PRIMARY KEY,
  hash TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(path: string): Db {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const version = db.pragma('user_version', { simple: true }) as number;
  if (version < 1) {
    db.exec(SCHEMA_V1);
    db.pragma('user_version = 1');
  }
  if (version < 2) {
    const columns = db.pragma('table_info(invoices)') as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === 'issue_next_at')) {
      db.exec(
        'ALTER TABLE invoices ADD COLUMN issue_next_at INTEGER NOT NULL DEFAULT 0',
      );
    }
    db.pragma('user_version = 2');
  }
  if (version < 3) {
    const columns = db.pragma('table_info(invoices)') as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === 'tax_bps')) {
      db.exec(
        'ALTER TABLE invoices ADD COLUMN tax_bps REAL NOT NULL DEFAULT 0',
      );
    }
    db.pragma('user_version = 3');
  }
  if (version < 4) {
    const columns = db.pragma('table_info(invoices)') as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === 'kind')) {
      db.exec(
        "ALTER TABLE invoices ADD COLUMN kind TEXT NOT NULL DEFAULT 'purchase'",
      );
    }
    if (!columns.some((column) => column.name === 'target_api_key_id')) {
      db.exec('ALTER TABLE invoices ADD COLUMN target_api_key_id TEXT');
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_invoices_target_key ON invoices(target_api_key_id)',
    );
    db.pragma('user_version = 4');
  }
  if (version < 5) {
    const columns = db.pragma('table_info(payments)') as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === 'orphaned_at')) {
      db.exec('ALTER TABLE payments ADD COLUMN orphaned_at INTEGER');
    }
    if (!columns.some((column) => column.name === 'block_time')) {
      db.exec('ALTER TABLE payments ADD COLUMN block_time INTEGER');
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_one_open_topup
        ON invoices(target_api_key_id)
        WHERE kind = 'topup'
          AND status IN ('AWAITING','PARTIAL','CONFIRMING','PAID','ISSUING');
      CREATE TABLE IF NOT EXISTS key_locks (
        lock_key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    db.pragma('user_version = 5');
  }
}

export function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('SQLITE_CONSTRAINT')
  );
}

export function getSetting(db: Db, key: string): string | null {
  const row = db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function getInvoice(db: Db, id: string): InvoiceRow | undefined {
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as
    | InvoiceRow
    | undefined;
}

export function getApiKeyByInvoice(
  db: Db,
  invoiceId: string,
): ApiKeyRow | undefined {
  return db
    .prepare('SELECT * FROM api_keys WHERE invoice_id = ?')
    .get(invoiceId) as ApiKeyRow | undefined;
}

export function getApiKeyById(
  db: Db,
  id: string,
): ApiKeyRow | undefined {
  return db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as
    | ApiKeyRow
    | undefined;
}

export function recordEvent(
  db: Db,
  invoiceId: string | null,
  type: string,
  detail?: Record<string, unknown>,
): void {
  db.prepare(
    'INSERT INTO events (invoice_id, type, detail, created_at) VALUES (?, ?, ?, ?)',
  ).run(
    invoiceId,
    type,
    detail ? JSON.stringify(detail) : null,
    Date.now(),
  );
}
