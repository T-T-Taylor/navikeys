import assert from 'node:assert/strict';
import test from 'node:test';
import { getApiKeyByInvoice } from '../src/db/index.js';
import type { InvoiceRow } from '../src/types.js';
import { KeyError } from '../src/services/keys.js';
import { TopUpError } from '../src/services/invoices.js';
import { VeniceError } from '../src/services/venice.js';
import { createHarness, type Harness } from './helpers.js';

async function paidInvoice(
  harness: Harness,
  usdCents = 1000,
): Promise<InvoiceRow> {
  const invoice = await harness.invoices.create(usdCents);
  harness.mockNavio.simulatePayment(invoice, invoice.nav_sats, 3);
  const paid = harness.invoices.get(invoice.id);
  assert.equal(paid?.status, 'PAID');
  assert.ok(paid);
  return paid;
}

test('invoices below the $10 minimum are rejected', async () => {
  const h = await createHarness();
  try {
    await assert.rejects(
      () => h.invoices.create(999),
      /Amount must be between 1000 and 5000 cents/,
    );
    const invoice = await h.invoices.create(1000);
    assert.equal(invoice.usd_cents, 1000);
  } finally {
    h.close();
  }
});

test('invoice allocation uses unique random subaddress indices', async () => {
  const h = await createHarness();
  try {
    const first = await h.invoices.create(1000);
    const second = await h.invoices.create(1000);
    const third = await h.invoices.create(1000);
    const indices = [
      first.subaddress_index,
      second.subaddress_index,
      third.subaddress_index,
    ];
    assert.equal(new Set(indices).size, 3);
    for (const index of indices) {
      assert.ok(Number.isInteger(index) && index >= 0 && index <= 0x7fffffff);
    }
    assert.equal(
      new Set([first.address, second.address, third.address]).size,
      3,
    );
    assert.equal(first.issue_next_at, 0);
    assert.equal(first.buffer_bps, 800);
    assert.equal(first.tax_bps, 7.5);
    assert.equal(first.nav_sats, 21_755_434_783);
    assert.equal(h.invoices.allSubaddresses().length, 3);
  } finally {
    h.close();
  }
});

test('partial payment can be topped up and confirms', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    const half = Math.floor(invoice.nav_sats / 2);
    h.mockNavio.simulatePayment(invoice, half, 1);
    let current = h.invoices.get(invoice.id);
    assert.equal(current?.status, 'PARTIAL');
    assert.equal(current?.received_sats, half);

    const remainder = invoice.nav_sats - half;
    h.mockNavio.simulatePayment(current!, remainder, 1);
    current = h.invoices.get(invoice.id);
    assert.equal(current?.status, 'CONFIRMING');
    assert.equal(current?.received_sats, invoice.nav_sats);

    h.mockNavio.advanceTip(2);
    current = h.invoices.get(invoice.id);
    assert.equal(current?.status, 'PAID');
    assert.ok(current?.paid_at);
  } finally {
    h.close();
  }
});

test('duplicate payment outputs are ignored', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    const payment = {
      txHash: 'tx-duplicate',
      outputHash: 'out-duplicate',
      amountSats: 1000,
      blockHeight: 999,
      account: invoice.subaddress_account,
      index: invoice.subaddress_index,
    };
    h.invoices.applyPayment(payment);
    h.invoices.applyPayment(payment);
    const row = h.db
      .prepare(
        'SELECT COUNT(*) AS count, COALESCE(SUM(amount_sats), 0) AS total FROM payments WHERE invoice_id = ?',
      )
      .get(invoice.id) as { count: number; total: number };
    assert.equal(row.count, 1);
    assert.equal(row.total, 1000);
  } finally {
    h.close();
  }
});

test('large invoices require six confirmations', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(2500);
    assert.equal(h.invoices.requiredConfirmations(invoice), 6);
    h.mockNavio.simulatePayment(invoice, invoice.nav_sats, 5);
    let current = h.invoices.get(invoice.id);
    assert.equal(current?.status, 'CONFIRMING');
    h.mockNavio.advanceTip(1);
    current = h.invoices.get(invoice.id);
    assert.equal(current?.status, 'PAID');
  } finally {
    h.close();
  }
});

test('unpaid invoice expires, and a late payment is recorded', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    h.db
      .prepare('UPDATE invoices SET payment_deadline = ? WHERE id = ?')
      .run(Date.now() - 1000, invoice.id);
    let current = h.invoices.refreshInvoice(
      h.invoices.get(invoice.id)!,
      h.mockNavio.health().height,
    );
    assert.equal(current.status, 'EXPIRED');

    h.mockNavio.simulatePayment(current, current.nav_sats, 3);
    current = h.invoices.get(invoice.id)!;
    assert.equal(current.status, 'UNDERPAID');
    assert.equal(current.received_sats, current.nav_sats);
    assert.equal(h.invoices.publicStatus(current).status, 'underpaid');
  } finally {
    h.close();
  }
});

test('a full payment seen before the deadline can confirm afterward', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    h.mockNavio.simulatePayment(invoice, invoice.nav_sats, 1);
    assert.equal(h.invoices.get(invoice.id)?.status, 'CONFIRMING');

    const deadline = Date.now() - 1000;
    h.db
      .prepare('UPDATE invoices SET payment_deadline = ? WHERE id = ?')
      .run(deadline, invoice.id);
    h.db
      .prepare('UPDATE payments SET seen_at = ?, block_time = ? WHERE invoice_id = ?')
      .run(deadline - 5000, deadline - 5000, invoice.id);

    let current = h.invoices.refreshInvoice(
      h.invoices.get(invoice.id)!,
      h.mockNavio.health().height,
    );
    assert.equal(current.status, 'CONFIRMING');
    assert.equal(current.received_sats, invoice.nav_sats);

    h.mockNavio.advanceTip(2);
    current = h.invoices.get(invoice.id)!;
    assert.equal(current.status, 'PAID');
  } finally {
    h.close();
  }
});

test('partial payment past the deadline becomes underpaid', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    h.mockNavio.simulatePayment(invoice, Math.floor(invoice.nav_sats / 3), 3);
    h.db
      .prepare('UPDATE invoices SET payment_deadline = ? WHERE id = ?')
      .run(Date.now() - 1000, invoice.id);
    const current = h.invoices.refreshInvoice(
      h.invoices.get(invoice.id)!,
      h.mockNavio.health().height,
    );
    assert.equal(current.status, 'UNDERPAID');
  } finally {
    h.close();
  }
});

test('issuance is idempotent and seed is revealed exactly once', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    assert.ok(invoice);
    await h.issuer.tick();
    const ready = h.invoices.get(invoice.id);
    assert.equal(ready?.status, 'READY');
    const key = getApiKeyByInvoice(h.db, invoice.id);
    assert.ok(key);
    assert.match(key.key_prefix, /^VENICE_INFERENCE_DRYRUN_/);
    assert.ok(key.secret_ciphertext);

    await h.issuer.tick();
    const again = getApiKeyByInvoice(h.db, invoice.id);
    assert.equal(again?.venice_key_id, key.venice_key_id);

    const revealed = h.keys.reveal(invoice.id);
    assert.match(revealed.secret, /^VENICE_INFERENCE_DRYRUN_/);
    assert.equal(h.invoices.get(invoice.id)?.status, 'REVEALED');
    const stored = getApiKeyByInvoice(h.db, invoice.id);
    assert.equal(stored?.secret_ciphertext, null);
    assert.throws(
      () => h.keys.reveal(invoice.id),
      (error: unknown) => error instanceof KeyError && error.statusCode === 409,
    );
  } finally {
    h.close();
  }
});

test('reissue revokes the old key and preserves only remaining credit', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    const first = getApiKeyByInvoice(h.db, invoice!.id)!;
    const firstSecret = h.keys.reveal(invoice!.id).secret;
    const oldVeniceId = first.venice_key_id;
    h.mockVenice.setUsage(oldVeniceId, 1.25);
    const orphan = await h.mockVenice.createInferenceKey({
      description: first.description,
      usdCents: 100,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const after = await h.keys.reissue(invoice!.id);
    assert.equal(after.status, 'READY');
    const replacement = getApiKeyByInvoice(h.db, invoice!.id)!;
    assert.notEqual(replacement.venice_key_id, oldVeniceId);
    assert.equal(replacement.usd_cap_cents, 875);
    assert.equal(replacement.usage_usd, 0);
    assert.equal(after.reissue_count, 1);
    await assert.rejects(
      () => h.mockVenice.getKey(oldVeniceId),
      (error: unknown) =>
        error instanceof VeniceError && error.statusCode === 404,
    );
    await assert.rejects(
      () => h.mockVenice.getKey(orphan.id),
      (error: unknown) =>
        error instanceof VeniceError && error.statusCode === 404,
    );

    const secondSecret = h.keys.reveal(invoice!.id).secret;
    assert.notEqual(secondSecret, firstSecret);
    await assert.rejects(
      () => h.keys.reissue(invoice!.id),
      (error: unknown) => error instanceof KeyError && error.statusCode === 409,
    );
  } finally {
    h.close();
  }
});

test('manual retry revokes an orphan before creating the replacement key', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    const description = `navikeys:${invoice.customer_ref}`;
    const orphan = await h.mockVenice.createInferenceKey({
      description,
      usdCents: invoice.usd_cents,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    h.db
      .prepare(
        "UPDATE invoices SET status = 'FAILED', issue_attempts = 10 WHERE id = ?",
      )
      .run(invoice.id);

    h.issuer.retry(invoice.id);
    await h.issuer.tick();

    assert.equal(h.invoices.get(invoice.id)?.status, 'READY');
    await assert.rejects(
      () => h.mockVenice.getKey(orphan.id),
      (error: unknown) =>
        error instanceof VeniceError && error.statusCode === 404,
    );
    const key = getApiKeyByInvoice(h.db, invoice.id);
    assert.ok(key);
    assert.notEqual(key.venice_key_id, orphan.id);
  } finally {
    h.close();
  }
});

test('reconciler marks exhausted and expired keys', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    let key = getApiKeyByInvoice(h.db, invoice!.id)!;
    h.mockVenice.setUsage(key.venice_key_id, 9.85);
    await h.reconciler.tick();
    key = getApiKeyByInvoice(h.db, invoice!.id)!;
    assert.equal(key.status, 'EXHAUSTED');

    h.db
      .prepare('UPDATE api_keys SET expires_at = ? WHERE invoice_id = ?')
      .run(Date.now() - 1000, invoice!.id);
    await h.reconciler.tick();
    key = getApiKeyByInvoice(h.db, invoice!.id)!;
    assert.equal(key.status, 'EXPIRED');
    assert.equal(h.invoices.get(invoice!.id)?.status, 'REVOKED');
  } finally {
    h.close();
  }
});

test('unrevealed secrets are deleted after retention and can be reissued', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.db
      .prepare('UPDATE api_keys SET created_at = ? WHERE invoice_id = ?')
      .run(Date.now() - 8 * 24 * 60 * 60_000, invoice!.id);
    await h.reconciler.tick();
    let key = getApiKeyByInvoice(h.db, invoice!.id)!;
    assert.equal(key.status, 'UNCLAIMED');
    assert.equal(key.secret_ciphertext, null);
    assert.equal(h.invoices.get(invoice!.id)?.status, 'UNCLAIMED');
    assert.equal(h.keys.canReissue(h.invoices.get(invoice!.id)!), true);

    await h.keys.reissue(invoice!.id);
    key = getApiKeyByInvoice(h.db, invoice!.id)!;
    assert.equal(key.status, 'ACTIVE');
    assert.ok(key.secret_ciphertext);
    assert.ok(key.created_at > Date.now() - 60_000);

    // The reissued secret gets a fresh retention window.
    await h.reconciler.tick();
    key = getApiKeyByInvoice(h.db, invoice!.id)!;
    assert.equal(key.status, 'ACTIVE');
    assert.ok(key.secret_ciphertext);
  } finally {
    h.close();
  }
});

test('unclaimed keys are revoked when they expire', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.db
      .prepare('UPDATE api_keys SET created_at = ? WHERE invoice_id = ?')
      .run(Date.now() - 8 * 24 * 60 * 60_000, invoice!.id);
    await h.reconciler.tick();
    assert.equal(getApiKeyByInvoice(h.db, invoice!.id)?.status, 'UNCLAIMED');

    h.db
      .prepare('UPDATE api_keys SET expires_at = ? WHERE invoice_id = ?')
      .run(Date.now() - 1000, invoice!.id);
    await h.reconciler.tick();

    assert.equal(getApiKeyByInvoice(h.db, invoice!.id)?.status, 'EXPIRED');
    assert.equal(h.invoices.get(invoice!.id)?.status, 'REVOKED');
  } finally {
    h.close();
  }
});

test('sales pause when the open invoice limit is reached', async () => {
  const h = await createHarness({ maxOpenInvoices: 1 });
  try {
    await h.invoices.create(1000);
    assert.match(h.invoices.salesPausedReason() ?? '', /Too many open invoices/);
  } finally {
    h.close();
  }
});

test('top-up raises the existing key cap and resets expiry without changing the secret', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);
    const original = h.invoices.get(invoice.id)!;
    assert.equal(original.status, 'REVEALED');
    // Simulate a key that is close to expiring before the top-up.
    h.db
      .prepare('UPDATE api_keys SET expires_at = ? WHERE invoice_id = ?')
      .run(Date.now() + 10 * 24 * 60 * 60_000, invoice.id);
    const before = getApiKeyByInvoice(h.db, invoice.id)!;
    assert.equal(before.usd_cap_cents, 1000);
    assert.equal(h.invoices.outstandingCents(), 1000);
    assert.equal(h.invoices.topUpEligibility(original).eligible, true);

    const topUp = await h.invoices.createTopUp(invoice.id, 1000);
    assert.equal(topUp.kind, 'topup');
    assert.equal(topUp.target_api_key_id, before.id);
    assert.equal(topUp.usd_cents, 1000);
    assert.equal(topUp.nav_sats, 21_755_434_783);
    assert.equal(topUp.tax_bps, 7.5);
    assert.equal(topUp.buffer_bps, 800);
    assert.notEqual(topUp.address, invoice.address);
    assert.equal(topUp.status, 'AWAITING');
    assert.equal(h.invoices.topUpEligibility(original).eligible, false);
    assert.match(
      h.invoices.topUpEligibility(original).reason ?? '',
      /already open/,
    );
    assert.equal(h.keys.canReissue(original), false);

    h.mockNavio.simulatePayment(topUp, topUp.nav_sats, 3);
    const paid = h.invoices.get(topUp.id)!;
    assert.equal(paid.status, 'PAID');
    assert.equal(h.invoices.outstandingCents(), 2000);

    const beforeTick = Date.now();
    await h.issuer.tick();
    const afterTick = Date.now();
    const applied = h.invoices.get(topUp.id)!;
    assert.equal(applied.status, 'APPLIED');
    assert.equal(applied.last_error, null);
    const after = getApiKeyByInvoice(h.db, invoice.id)!;
    assert.equal(after.usd_cap_cents, 2000);
    assert.equal(after.status, 'ACTIVE');
    assert.equal(after.venice_key_id, before.venice_key_id);
    assert.equal(after.description, before.description);
    const ttlMs = h.config.keyTtlDays * 24 * 60 * 60_000;
    assert.ok(after.expires_at > before.expires_at);
    assert.ok(after.expires_at >= beforeTick + ttlMs);
    assert.ok(after.expires_at <= afterTick + ttlMs);
    const remoteAfter = await h.mockVenice.getKey(after.venice_key_id);
    assert.equal(remoteAfter.capUsd, 20);
    assert.equal(
      remoteAfter.expiresAt,
      new Date(after.expires_at).toISOString(),
    );
    assert.equal(h.invoices.outstandingCents(), 2000);
    assert.equal(h.invoices.get(invoice.id)?.status, 'REVEALED');

    // A second worker pass must not apply the same top-up twice.
    await h.issuer.tick();
    assert.equal(getApiKeyByInvoice(h.db, invoice.id)?.usd_cap_cents, 2000);
    assert.equal(
      h.invoices.topUpEligibility(h.invoices.get(invoice.id)!).eligible,
      true,
    );
  } finally {
    h.close();
  }
});

test('top-ups require an eligible key and a valid amount', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    await assert.rejects(
      () => h.invoices.createTopUp(invoice.id, 1000),
      (error: unknown) =>
        error instanceof TopUpError && error.statusCode === 409,
    );

    h.mockNavio.simulatePayment(invoice, invoice.nav_sats, 3);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);

    await assert.rejects(
      () => h.invoices.createTopUp(invoice.id, 999),
      (error: unknown) =>
        error instanceof TopUpError && error.statusCode === 400,
    );
    await assert.rejects(
      () => h.invoices.createTopUp(invoice.id, 5001),
      (error: unknown) =>
        error instanceof TopUpError && error.statusCode === 400,
    );

    const topUp = await h.invoices.createTopUp(invoice.id, 1000);
    await assert.rejects(
      () => h.invoices.createTopUp(invoice.id, 1000),
      /already open/,
    );
    await assert.rejects(
      () => h.invoices.createTopUp(topUp.id, 1000),
      /cannot be topped up again/,
    );

    h.db
      .prepare("UPDATE invoices SET status = 'EXPIRED' WHERE id = ?")
      .run(topUp.id);
    h.db
      .prepare('UPDATE api_keys SET expires_at = ? WHERE invoice_id = ?')
      .run(Date.now() - 1000, invoice.id);
    const eligibility = h.invoices.topUpEligibility(
      h.invoices.get(invoice.id)!,
    );
    assert.equal(eligibility.eligible, false);
    assert.match(eligibility.reason ?? '', /expired/);
    await assert.rejects(
      () => h.invoices.createTopUp(invoice.id, 1000),
      /expired/,
    );
  } finally {
    h.close();
  }
});

test('top-up on an exhausted key reactivates it and retries safely', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);
    const key = getApiKeyByInvoice(h.db, invoice.id)!;
    h.mockVenice.setUsage(key.venice_key_id, 9.9);
    await h.reconciler.tick();
    assert.equal(getApiKeyByInvoice(h.db, invoice.id)?.status, 'EXHAUSTED');

    const topUp = await h.invoices.createTopUp(invoice.id, 1000);
    h.mockNavio.simulatePayment(topUp, topUp.nav_sats, 3);

    const realUpdate = h.mockVenice.updateKey.bind(h.mockVenice);
    let calls = 0;
    h.mockVenice.updateKey = async (id, updates) => {
      calls += 1;
      if (calls === 1) throw new Error('temporary failure');
      await realUpdate(id, updates);
    };

    await h.issuer.tick();
    const retryable = h.invoices.get(topUp.id)!;
    assert.equal(retryable.status, 'PAID');
    assert.match(retryable.last_error ?? '', /temporary failure/);

    h.db
      .prepare('UPDATE invoices SET issue_next_at = 0 WHERE id = ?')
      .run(topUp.id);
    await h.issuer.tick();
    const applied = h.invoices.get(topUp.id)!;
    assert.equal(applied.status, 'APPLIED');
    const after = getApiKeyByInvoice(h.db, invoice.id)!;
    assert.equal(after.usd_cap_cents, 2000);
    assert.equal(after.status, 'ACTIVE');
    assert.equal(after.usage_usd, 9.9);
    assert.equal((await h.mockVenice.getKey(key.venice_key_id)).capUsd, 20);
    assert.equal(calls, 2);
  } finally {
    h.close();
  }
});

test('top-up fails cleanly if the key expires before application', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);
    const key = getApiKeyByInvoice(h.db, invoice.id)!;
    const topUp = await h.invoices.createTopUp(invoice.id, 1000);
    h.mockNavio.simulatePayment(topUp, topUp.nav_sats, 3);
    h.db
      .prepare('UPDATE api_keys SET expires_at = ? WHERE id = ?')
      .run(Date.now() - 1000, key.id);

    await h.issuer.tick();
    const after = h.invoices.get(topUp.id)!;
    assert.equal(after.status, 'FAILED');
    assert.match(after.last_error ?? '', /expired/);
    assert.equal(getApiKeyByInvoice(h.db, invoice.id)?.usd_cap_cents, 1000);
  } finally {
    h.close();
  }
});

test('reissue after a top-up preserves the increased credit', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);
    const topUp = await h.invoices.createTopUp(invoice.id, 1000);
    h.mockNavio.simulatePayment(topUp, topUp.nav_sats, 3);
    await h.issuer.tick();
    assert.equal(h.invoices.get(topUp.id)?.status, 'APPLIED');

    const key = getApiKeyByInvoice(h.db, invoice.id)!;
    h.mockVenice.setUsage(key.venice_key_id, 2.5);
    const after = await h.keys.reissue(invoice.id);
    assert.equal(after.status, 'READY');
    const replacement = getApiKeyByInvoice(h.db, invoice.id)!;
    assert.notEqual(replacement.venice_key_id, key.venice_key_id);
    assert.equal(replacement.usd_cap_cents, 1750);
    assert.equal(replacement.usage_usd, 0);
  } finally {
    h.close();
  }
});

test('an on-time payment detected after the deadline still counts using block time', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    const deadline = Date.now() - 1000;
    h.db
      .prepare('UPDATE invoices SET payment_deadline = ? WHERE id = ?')
      .run(deadline, invoice.id);
    const tip = h.mockNavio.health().height;
    h.invoices.applyPayment({
      txHash: 'tx-on-time',
      outputHash: 'out-on-time',
      amountSats: invoice.nav_sats,
      blockHeight: tip - 2,
      // Block timestamp is in Unix seconds on the real wallet.
      blockTime: Math.floor((deadline - 5000) / 1000),
      account: invoice.subaddress_account,
      index: invoice.subaddress_index,
    });
    const current = h.invoices.refreshInvoice(
      h.invoices.get(invoice.id)!,
      tip,
    );
    assert.equal(current.status, 'PAID');
    await h.issuer.tick();
    assert.equal(h.invoices.get(invoice.id)?.status, 'READY');
  } finally {
    h.close();
  }
});

test('a late full payment is underpaid even before the expiry sweep runs', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    h.db
      .prepare('UPDATE invoices SET payment_deadline = ? WHERE id = ?')
      .run(Date.now() - 1000, invoice.id);
    // Do not call refreshInvoice/expireStale first: a payment can land just
    // after the deadline before the periodic expiry sweep marks it EXPIRED.
    h.mockNavio.simulatePayment(invoice, invoice.nav_sats, 3);
    const current = h.invoices.get(invoice.id)!;
    assert.equal(current.status, 'UNDERPAID');
    await h.issuer.tick();
    assert.equal(getApiKeyByInvoice(h.db, invoice.id), undefined);
  } finally {
    h.close();
  }
});

test('a reorg before issuance removes the payment and blocks issuing', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    const outputHash = h.mockNavio.simulatePayment(
      invoice,
      invoice.nav_sats,
      3,
    );
    assert.equal(h.invoices.get(invoice.id)?.status, 'PAID');

    assert.equal(h.mockNavio.orphanPayment(outputHash), true);
    const afterReorg = h.invoices.get(invoice.id)!;
    assert.equal(afterReorg.status, 'AWAITING');
    assert.equal(afterReorg.received_sats, 0);
    const payment = h.db
      .prepare(
        'SELECT orphaned_at FROM payments WHERE output_hash = ?',
      )
      .get(outputHash) as { orphaned_at: number | null };
    assert.ok(payment.orphaned_at);

    await h.issuer.tick();
    assert.equal(h.invoices.get(invoice.id)?.status, 'AWAITING');
    assert.equal(getApiKeyByInvoice(h.db, invoice.id), undefined);

    // Re-mining after the reorg is detected as a fresh payment and restores it.
    h.mockNavio.simulatePayment(invoice, invoice.nav_sats, 3);
    assert.equal(h.invoices.get(invoice.id)?.status, 'PAID');
    await h.issuer.tick();
    assert.equal(h.invoices.get(invoice.id)?.status, 'READY');
  } finally {
    h.close();
  }
});

test('a reorg after issuance is recorded without revoking the key', async () => {
  const h = await createHarness();
  try {
    const invoice = await h.invoices.create(1000);
    const outputHash = h.mockNavio.simulatePayment(
      invoice,
      invoice.nav_sats,
      3,
    );
    await h.issuer.tick();
    assert.equal(h.invoices.get(invoice.id)?.status, 'READY');
    const key = getApiKeyByInvoice(h.db, invoice.id)!;

    h.mockNavio.orphanPayment(outputHash);
    assert.equal(h.invoices.get(invoice.id)?.status, 'READY');
    assert.equal(getApiKeyByInvoice(h.db, invoice.id)?.status, 'ACTIVE');
    assert.ok(await h.mockVenice.getKey(key.venice_key_id));
    const event = h.db
      .prepare(
        "SELECT COUNT(*) AS count FROM events WHERE invoice_id = ? AND type = 'payment.orphaned_after_issuance'",
      )
      .get(invoice.id) as { count: number };
    assert.equal(event.count, 1);
  } finally {
    h.close();
  }
});

test('only one of two concurrent top-up requests creates an invoice', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);

    const results = await Promise.allSettled([
      h.invoices.createTopUp(invoice.id, 1000),
      h.invoices.createTopUp(invoice.id, 1000),
    ]);
    assert.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      1,
    );
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    assert.ok(rejected);
    assert.ok(rejected.reason instanceof TopUpError);
    assert.equal(rejected.reason.statusCode, 409);

    const key = getApiKeyByInvoice(h.db, invoice.id)!;
    const open = h.db
      .prepare(
        "SELECT COUNT(*) AS count FROM invoices WHERE kind = 'topup' AND target_api_key_id = ?",
      )
      .get(key.id) as { count: number };
    assert.equal(open.count, 1);
  } finally {
    h.close();
  }
});

test('top-up creation is blocked while a reissue is in progress', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const realListKeys = h.mockVenice.listKeys.bind(h.mockVenice);
    h.mockVenice.listKeys = async () => {
      entered();
      await gate;
      return realListKeys();
    };

    const reissue = h.keys.reissue(invoice.id);
    await enteredPromise;
    await assert.rejects(
      () => h.invoices.createTopUp(invoice.id, 1000),
      (error: unknown) =>
        error instanceof TopUpError &&
        error.statusCode === 409 &&
        /in progress/.test(error.message),
    );
    release();
    await reissue;

    const topUp = await h.invoices.createTopUp(invoice.id, 1000);
    assert.equal(topUp.kind, 'topup');
  } finally {
    h.close();
  }
});

test('issuer retry aborts when it cannot verify orphan cleanup', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    const description = `navikeys:${invoice.customer_ref}`;
    const orphan = await h.mockVenice.createInferenceKey({
      description,
      usdCents: invoice.usd_cents,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    h.db
      .prepare(
        "UPDATE invoices SET status = 'FAILED', issue_attempts = 10 WHERE id = ?",
      )
      .run(invoice.id);
    h.issuer.retry(invoice.id);

    const realListKeys = h.mockVenice.listKeys.bind(h.mockVenice);
    h.mockVenice.listKeys = async () => {
      throw new Error('Venice list unavailable');
    };
    await h.issuer.tick();

    const retryable = h.invoices.get(invoice.id)!;
    assert.equal(retryable.status, 'PAID');
    assert.match(retryable.last_error ?? '', /Venice list unavailable/);
    assert.equal(getApiKeyByInvoice(h.db, invoice.id), undefined);
    assert.ok(await h.mockVenice.getKey(orphan.id));

    h.mockVenice.listKeys = realListKeys;
    h.db
      .prepare('UPDATE invoices SET issue_next_at = 0 WHERE id = ?')
      .run(invoice.id);
    await h.issuer.tick();
    assert.equal(h.invoices.get(invoice.id)?.status, 'READY');
    await assert.rejects(
      () => h.mockVenice.getKey(orphan.id),
      (error: unknown) =>
        error instanceof VeniceError && error.statusCode === 404,
    );
    const keys = await h.mockVenice.listKeys();
    assert.equal(
      keys.filter((key) => key.description === description).length,
      1,
    );
  } finally {
    h.close();
  }
});

test('reissue aborts if orphan cleanup cannot be verified', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);
    const key = getApiKeyByInvoice(h.db, invoice.id)!;

    const realListKeys = h.mockVenice.listKeys.bind(h.mockVenice);
    h.mockVenice.listKeys = async () => {
      throw new Error('Venice list unavailable');
    };
    await assert.rejects(
      () => h.keys.reissue(invoice.id),
      (error: unknown) => error instanceof KeyError && error.statusCode === 502,
    );
    assert.equal(getApiKeyByInvoice(h.db, invoice.id)?.venice_key_id, key.venice_key_id);
    assert.equal(h.invoices.get(invoice.id)?.reissue_count, 0);
    assert.ok(await h.mockVenice.getKey(key.venice_key_id));

    h.mockVenice.listKeys = realListKeys;
    const after = await h.keys.reissue(invoice.id);
    assert.equal(after.status, 'READY');
  } finally {
    h.close();
  }
});

test('reissue aborts if current key usage cannot be read', async () => {
  const h = await createHarness();
  try {
    const invoice = await paidInvoice(h);
    await h.issuer.tick();
    h.keys.reveal(invoice.id);
    const key = getApiKeyByInvoice(h.db, invoice.id)!;

    const realGetKey = h.mockVenice.getKey.bind(h.mockVenice);
    h.mockVenice.getKey = async (id: string) => {
      if (id === key.venice_key_id) throw new Error('Venice getKey unavailable');
      return realGetKey(id);
    };
    await assert.rejects(
      () => h.keys.reissue(invoice.id),
      (error: unknown) =>
        error instanceof KeyError &&
        error.statusCode === 502 &&
        /Could not read old key usage/.test(error.message),
    );
    assert.equal(getApiKeyByInvoice(h.db, invoice.id)?.venice_key_id, key.venice_key_id);
    assert.equal(h.invoices.get(invoice.id)?.reissue_count, 0);
    assert.ok(await realGetKey(key.venice_key_id));

    h.mockVenice.getKey = realGetKey;
    const after = await h.keys.reissue(invoice.id);
    assert.equal(after.status, 'READY');
  } finally {
    h.close();
  }
});
