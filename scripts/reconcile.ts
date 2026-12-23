#!/usr/bin/env tsx
/**
 * Run one reconciliation pass outside the web process.
 *
 * Syncs Venice key usage, revokes expired keys, and deletes unrevealed secrets
 * past their retention window. It does not open the Navio wallet, so it is safe
 * to run while the server is up. Invoice expiry needs the chain watcher and is
 * left to the running server.
 *
 *   tsx scripts/reconcile.ts
 */

import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import { createLogger } from '../src/logger.js';
import { InvoiceService } from '../src/services/invoices.js';
import { createNavioWallet } from '../src/services/navio.js';
import { PricingService } from '../src/services/pricing.js';
import { Reconciler } from '../src/services/reconciler.js';
import { createVeniceAdmin } from '../src/services/venice.js';

function summary(db: ReturnType<typeof openDb>): string {
  const invoices = db
    .prepare('SELECT status, COUNT(*) AS count FROM invoices GROUP BY status')
    .all() as Array<{ status: string; count: number }>;
  const keys = db
    .prepare('SELECT status, COUNT(*) AS count FROM api_keys GROUP BY status')
    .all() as Array<{ status: string; count: number }>;
  const fmt = (rows: Array<{ status: string; count: number }>) =>
    rows.length === 0
      ? 'none'
      : rows.map((row) => `${row.status}=${row.count}`).join(' ');
  return `invoices: ${fmt(invoices)}\nkeys:     ${fmt(keys)}`;
}

const config = loadConfig();
const logger = createLogger(config.logLevel);
const db = openDb(config.dbPath);
const navio = createNavioWallet(config, logger);
const venice = createVeniceAdmin(config, logger);
const pricing = new PricingService(db, {
  bufferBps: config.priceBufferBps,
  taxBps: config.priceTaxBps,
  cacheSeconds: config.priceCacheSeconds,
  staleSeconds: config.priceStaleSeconds,
  dryRun: config.dryRun,
  dryRunRate: config.dryRunNavUsd,
});
const invoices = new InvoiceService(db, pricing, navio, config, logger);
const reconciler = new Reconciler(
  db,
  venice,
  invoices,
  config,
  logger,
);

console.log(`Mode: ${config.dryRun ? 'dry-run' : 'live'}`);
console.log('Before:');
console.log(summary(db));

try {
  await reconciler.tick({ expireInvoices: false });
  console.log('\nAfter:');
  console.log(summary(db));
  console.log('\nReconcile pass complete.');
  console.log(
    'Invoice expiry is handled by the running server, which also scans for missed payments.',
  );
} finally {
  await navio.stop().catch(() => undefined);
  db.close();
}
