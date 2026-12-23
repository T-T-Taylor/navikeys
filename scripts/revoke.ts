#!/usr/bin/env tsx
/**
 * Revoke a Venice key and mark it revoked locally.
 *
 *   tsx scripts/revoke.ts <invoice-id|venice-key-id> --yes
 *
 * Use --yes for non-interactive use. The script prints only the key prefix,
 * never the secret.
 */

import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../src/config.js';
import {
  getApiKeyByInvoice,
  getInvoice,
  recordEvent,
  type Db,
} from '../src/db/index.js';
import { openDb } from '../src/db/index.js';
import { createLogger } from '../src/logger.js';
import { KeyMutationLock, LockBusyError } from '../src/services/keylock.js';
import { createVeniceAdmin } from '../src/services/venice.js';
import type { ApiKeyRow } from '../src/types.js';

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error('Refusing to revoke without --yes in a non-interactive shell.');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function findKey(db: Db, selector: string): ApiKeyRow | undefined {
  const invoice = getInvoice(db, selector);
  if (invoice) return getApiKeyByInvoice(db, invoice.id);
  return db
    .prepare('SELECT * FROM api_keys WHERE venice_key_id = ?')
    .get(selector) as ApiKeyRow | undefined;
}

const args = process.argv.slice(2);
const yes = args.includes('--yes');
const selector = args.find((arg) => !arg.startsWith('--'));
if (!selector) {
  console.error(
    'Usage: tsx scripts/revoke.ts <invoice-id|venice-key-id> [--yes]',
  );
  process.exit(2);
}

const config = loadConfig();
const logger = createLogger(config.logLevel);
const db = openDb(config.dbPath);
const venice = createVeniceAdmin(config, logger);
const key = findKey(db, selector);

if (!key) {
  console.error(`No key found for ${selector}.`);
  db.close();
  process.exit(1);
}

if (key.status === 'REVOKED') {
  console.log(`Key ${key.venice_key_id} is already revoked locally.`);
  db.close();
  process.exit(0);
}

console.log(
  [
    `Invoice:   ${key.invoice_id}`,
    `Venice id: ${key.venice_key_id}`,
    `Prefix:    ${key.key_prefix}...`,
    `Status:    ${key.status}`,
    `Usage:     $${key.usage_usd.toFixed(4)} of $${(key.usd_cap_cents / 100).toFixed(2)}`,
  ].join('\n'),
);

if (!yes) {
  const ok = await confirm('Revoke this key permanently?');
  if (!ok) {
    console.log('Cancelled.');
    db.close();
    process.exit(1);
  }
}

try {
  const locks = new KeyMutationLock(db);
  await locks.withLock(key.invoice_id, async () => {
    await venice.revokeKey(key.venice_key_id);
    const now = Date.now();
    const write = db.transaction(() => {
      db.prepare(
        "UPDATE api_keys SET status = 'REVOKED', revoked_at = ?, secret_ciphertext = NULL, secret_iv = NULL, secret_tag = NULL WHERE id = ?",
      ).run(now, key.id);
      db.prepare(
        `UPDATE invoices SET status = 'REVOKED', updated_at = ?
         WHERE id = ?
           AND status NOT IN ('AWAITING','PARTIAL','CONFIRMING','EXPIRED','UNDERPAID')`,
      ).run(now, key.invoice_id);
      recordEvent(db, key.invoice_id, 'key.revoked_manually', {
        veniceKeyId: key.venice_key_id,
      });
    });
    write();
  });
  console.log(`Revoked ${key.venice_key_id}.`);
} catch (error) {
  if (error instanceof LockBusyError) {
    console.error(
      'Revoke aborted: another key operation is in progress. Try again shortly.',
    );
  } else {
    console.error(
      `Revoke failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  process.exitCode = 1;
} finally {
  db.close();
}
