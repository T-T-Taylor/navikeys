#!/usr/bin/env tsx
/**
 * Retry key issuance for one invoice after the automatic attempts failed.
 *
 *   tsx scripts/retry-issuance.ts <invoice-id>
 *
 * A FAILED invoice is moved back to PAID first. If the invoice is already PAID
 * (for example while backing off), this runs an immediate attempt. It never
 * reveals or prints the key secret.
 */

import { loadConfig } from '../src/config.js';
import {
  getApiKeyById,
  getApiKeyByInvoice,
  getInvoice,
  openDb,
} from '../src/db/index.js';
import { createLogger } from '../src/logger.js';
import { Issuer } from '../src/services/issuer.js';
import { createVeniceAdmin } from '../src/services/venice.js';

const invoiceId = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
if (!invoiceId) {
  console.error('Usage: tsx scripts/retry-issuance.ts <invoice-id>');
  process.exit(2);
}

const config = loadConfig();
const logger = createLogger(config.logLevel);
const db = openDb(config.dbPath);
const venice = createVeniceAdmin(config, logger);
const issuer = new Issuer(db, venice, config, logger);

try {
  let invoice = getInvoice(db, invoiceId);
  if (!invoice) {
    console.error(`Invoice ${invoiceId} not found.`);
    process.exitCode = 1;
  } else if (invoice.status === 'FAILED') {
    invoice = issuer.retry(invoiceId);
    console.log(`Reset ${invoiceId} from FAILED to ${invoice?.status}.`);
  } else if (invoice.status !== 'PAID') {
    console.error(
      `Invoice is ${invoice.status}; only PAID or FAILED invoices can be retried.`,
    );
    process.exitCode = 1;
  }

  if (process.exitCode !== 1) {
    if (invoice?.kind === 'topup') {
      const after = await issuer.issueNow(invoiceId);
      console.log(`Top-up invoice status: ${after?.status ?? 'missing'}`);
      if (after?.last_error) console.log(`Last error: ${after.last_error}`);
      if (after?.status === 'APPLIED') {
        const key = after.target_api_key_id
          ? getApiKeyById(db, after.target_api_key_id)
          : undefined;
        if (key) {
          console.log(
            `Top-up applied. Key cap is now $${(key.usd_cap_cents / 100).toFixed(2)}.`,
          );
        }
      } else {
        console.error('Top-up was not applied. Check the logs and Venice status.');
        process.exitCode = 1;
      }
    } else {
      const before = getApiKeyByInvoice(db, invoiceId);
      if (before) {
        console.log(`Invoice already has key ${before.venice_key_id}.`);
      } else {
        const after = await issuer.issueNow(invoiceId);
        console.log(`Invoice status: ${after?.status ?? 'missing'}`);
        if (after?.last_error) console.log(`Last error: ${after.last_error}`);
        const key = getApiKeyByInvoice(db, invoiceId);
        if (key) {
          console.log(
            `Key created: ${key.venice_key_id} (${key.key_prefix}...), ` +
              `cap $${(key.usd_cap_cents / 100).toFixed(2)}`,
          );
        } else {
          console.error('No key was created. Check the logs and Venice quota.');
          process.exitCode = 1;
        }
      }
    }
  }
} finally {
  db.close();
}
