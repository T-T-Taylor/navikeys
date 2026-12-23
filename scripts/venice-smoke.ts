#!/usr/bin/env tsx
/**
 * Exercise the Venice Admin API with a real, tiny key.
 *
 * Creates a $0.10 inference key that expires in one hour, reads it back,
 * checks it appears in the key list, then revokes it. The secret is never
 * printed. Requires VENICE_ADMIN_KEY.
 *
 *   tsx scripts/venice-smoke.ts
 */

import { loadEnvFile } from 'node:process';
import { createLogger } from '../src/logger.js';
import {
  HttpVeniceAdmin,
  VeniceError,
} from '../src/services/venice.js';

try {
  loadEnvFile();
} catch {
  // Optional .env; environment variables are enough.
}

const adminKey = process.env.VENICE_ADMIN_KEY?.trim();
if (!adminKey) {
  console.error('VENICE_ADMIN_KEY is required.');
  process.exit(2);
}

const apiBase = (
  process.env.VENICE_API_BASE || 'https://api.venice.ai/api/v1'
).replace(/\/+$/, '');
const usdCents = Number.parseInt(
  process.env.VENICE_SMOKE_USD_CENTS || '10',
  10,
);
if (!Number.isInteger(usdCents) || usdCents < 1 || usdCents > 100) {
  console.error('VENICE_SMOKE_USD_CENTS must be between 1 and 100.');
  process.exit(2);
}

const logger = createLogger(process.env.LOG_LEVEL || 'warn');
const venice = new HttpVeniceAdmin(
  { veniceAdminKey: adminKey, veniceApiBase: apiBase },
  logger,
);

const description = `navikeys-smoke-${Date.now()}`;
let createdId: string | null = null;
let exitCode = 0;

console.log(`Venice Admin API smoke test against ${apiBase}`);
console.log(`Creating a $${(usdCents / 100).toFixed(2)} key: ${description}`);

try {
  const created = await venice.createInferenceKey({
    description,
    usdCents,
    expiresAt: new Date(Date.now() + 60 * 60_000),
  });
  createdId = created.id;
  console.log(`Created key id: ${created.id}`);
  console.log(`Secret prefix: ${created.secret.slice(0, 12)}... (not logged)`);
  if (!created.secret.startsWith('VENICE_INFERENCE_')) {
    console.warn(
      'Warning: the secret does not start with VENICE_INFERENCE_. ' +
        'Check apiKeyType handling before selling this key.',
    );
  }

  const remote = await venice.getKey(created.id);
  console.log(
    `Read back: status=${remote.status ?? 'unknown'} ` +
      `usage=$${remote.usageUsd.toFixed(4)} expires=${remote.expiresAt ?? 'none'}`,
  );
  if (remote.description !== description) {
    throw new Error(
      `Description mismatch: expected "${description}", got "${remote.description}"`,
    );
  }

  const keys = await venice.listKeys();
  if (!keys.some((key) => key.id === created.id)) {
    throw new Error('The new key is missing from GET /api_keys');
  }
  console.log(`Listed ${keys.length} key(s); the new key is present.`);

  console.log(
    '\nNote: the live shop sets diem: 0 because DIEM does not count toward the\n' +
      'USD cap. The admin account still needs USD/bundled/earned credits.\n',
  );
} catch (error) {
  exitCode = 1;
  if (error instanceof VeniceError) {
    console.error(`Venice error ${error.statusCode}: ${error.message}`);
    if (error.body) console.error(error.body);
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
} finally {
  if (createdId) {
    try {
      await venice.revokeKey(createdId);
      console.log(`Revoked ${createdId}.`);
    } catch (error) {
      exitCode = 1;
      console.error(
        `Could not revoke ${createdId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      console.error('Revoke it manually from the Venice dashboard.');
    }
  }
}

process.exit(exitCode);
