#!/usr/bin/env tsx
/**
 * Operator-only key reissue.
 *
 *   tsx scripts/reissue.ts <invoice-id> [--yes]
 *
 * Self-service reissue was removed from the public site because the invoice
 * link alone is not proof of ownership. Run this locally on the shop host
 * after verifying the request out of band. The old key is revoked and a new
 * key with the remaining credit is created; the customer reveals it once via
 * their invoice link. This script never prints a key secret.
 */

import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../src/config.js';
import { getApiKeyByInvoice, getInvoice, openDb } from '../src/db/index.js';
import { createLogger } from '../src/logger.js';
import { KeyError, KeyService } from '../src/services/keys.js';
import { createVeniceAdmin } from '../src/services/venice.js';

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error('Refusing to reissue without --yes in a non-interactive shell.');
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

const args = process.argv.slice(2);
const yes = args.includes('--yes');
const invoiceId = args.find((arg) => !arg.startsWith('--'));
if (!invoiceId) {
  console.error('Usage: tsx scripts/reissue.ts <invoice-id> [--yes]');
  process.exit(2);
}

const config = loadConfig();
const logger = createLogger(config.logLevel);
const db = openDb(config.dbPath);
const venice = createVeniceAdmin(config, logger);
const keys = new KeyService(db, venice, config, logger);

try {
  const invoice = getInvoice(db, invoiceId);
  const key = invoice ? getApiKeyByInvoice(db, invoice.id) : undefined;
  if (!invoice || !key) {
    console.error(`No invoice/key found for ${invoiceId}.`);
    process.exitCode = 1;
  } else {
    console.log(
      [
        `Invoice:   ${invoice.id}`,
        `Status:    ${invoice.status}`,
        `Venice id: ${key.venice_key_id}`,
        `Prefix:    ${key.key_prefix}...`,
        `Cap:       $${(key.usd_cap_cents / 100).toFixed(2)}`,
        `Usage:     $${key.usage_usd.toFixed(4)}`,
        `Expires:   ${new Date(key.expires_at).toISOString()}`,
        `Reissues:  ${invoice.reissue_count}/${config.reissueLimit}`,
      ].join('\n'),
    );

    if (!yes && !(await confirm('Reissue this key now?'))) {
      console.log('Cancelled.');
      process.exitCode = 1;
    } else {
      const after = await keys.reissue(invoice.id);
      const replacement = getApiKeyByInvoice(db, invoice.id);
      console.log(
        `Reissued. Invoice status: ${after.status}. ` +
          `New key: ${replacement?.venice_key_id ?? 'missing'} ` +
          `(${replacement?.key_prefix ?? '?'}...), ` +
          `cap $${((replacement?.usd_cap_cents ?? 0) / 100).toFixed(2)}. ` +
          'The customer can reveal it once from their invoice link.',
      );
    }
  }
} catch (error) {
  console.error(
    `Reissue failed: ${
      error instanceof KeyError || error instanceof Error
        ? error.message
        : String(error)
    }`,
  );
  process.exitCode = 1;
} finally {
  db.close();
}
