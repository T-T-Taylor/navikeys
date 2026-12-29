import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { FeedbackService } from '../src/services/feedback.js';
import { createHarness } from './helpers.js';

async function setup(
  overrides: Partial<Config> = {},
  options: { feedbackFetch?: typeof fetch } = {},
) {
  const h = await createHarness(overrides);
  const ctx: AppContext = {
    config: h.config,
    db: h.db,
    logger: h.logger,
    pricing: h.pricing,
    navio: h.mockNavio,
    venice: h.mockVenice,
    invoices: h.invoices,
    keys: h.keys,
    issuer: h.issuer,
    reconciler: h.reconciler,
    limiter: h.limiter,
    feedback: options.feedbackFetch
      ? new FeedbackService(h.config, h.logger, options.feedbackFetch)
      : h.feedback,
    feedbackLimiter: h.feedbackLimiter,
    mockNavio: h.mockNavio,
    mockVenice: h.mockVenice,
  };
  const app = await buildApp(ctx);
  return { h, app };
}

test('dry-run storefront: create, pay, issue, reveal', async () => {
  const { h, app } = await setup();
  try {
    const home = await app.inject({ method: 'GET', url: '/' });
    assert.equal(home.statusCode, 200);
    assert.match(home.body, /DRY RUN/);
    assert.match(home.body, /Buy a Venice API key with NAV/);
    assert.match(home.body, /0\.075% Venice tax included/);
    assert.match(home.body, /Amount fixed for 30 min/);
    assert.match(home.body, /Custom amount \(\$10\.00–\$50\.00\)/);
    assert.match(home.body, /Top up an active key later from its invoice page/);
    assert.match(home.body, /href="\/topup"/);

    const created = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'usd=10',
    });
    assert.equal(created.statusCode, 303);
    const location = created.headers.location;
    assert.equal(typeof location, 'string');
    const invoiceId = String(location).replace('/i/', '');
    assert.match(invoiceId, /^[a-z2-7]{26}$/);

    const page = await app.inject({ method: 'GET', url: `/i/${invoiceId}` });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Awaiting payment/);
    assert.match(page.body, /nav1mock/);
    assert.match(page.body, /Venice tax<\/dt><dd>0\.075%<\/dd>/);

    const paid = await app.inject({
      method: 'POST',
      url: `/dev/pay/${invoiceId}?confs=3`,
    });
    assert.equal(paid.statusCode, 200);
    const paidBody = paid.json() as { status: { status: string } };
    assert.equal(paidBody.status.status, 'issuing');

    await h.issuer.tick();
    const ready = await h.invoices.get(invoiceId);
    assert.equal(ready?.status, 'READY');

    const readyPage = await app.inject({
      method: 'GET',
      url: `/i/${invoiceId}`,
    });
    assert.match(readyPage.body, /Reveal my API key/);

    const revealed = await app.inject({
      method: 'POST',
      url: `/i/${invoiceId}/reveal`,
    });
    assert.equal(revealed.statusCode, 200);
    assert.match(revealed.body, /Copy this key now/);
    assert.match(revealed.body, /Save these before you leave/);
    assert.match(revealed.body, /Copy invoice link/);
    assert.match(revealed.body, new RegExp(`/i/${invoiceId}`));
    const secret = revealed.body.match(
      /VENICE_INFERENCE_DRYRUN_[a-z2-7]+/,
    )?.[0];
    assert.ok(secret);

    const second = await app.inject({
      method: 'POST',
      url: `/i/${invoiceId}/reveal`,
    });
    assert.equal(second.statusCode, 409);

    const status = await app.inject({
      method: 'GET',
      url: `/i/${invoiceId}/status`,
    });
    assert.equal(status.statusCode, 200);
    assert.equal(
      (status.json() as { status: string }).status,
      'revealed',
    );

    const health = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(health.statusCode, 200);
    const healthBody = health.json() as { mode: string; ok: boolean };
    assert.equal(healthBody.mode, 'dry-run');
    assert.equal(healthBody.ok, true);
  } finally {
    await app.close();
    h.close();
  }
});

test('dry-run top-up flow raises the key cap', async () => {
  const { h, app } = await setup();
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'usd=10',
    });
    assert.equal(created.statusCode, 303);
    const invoiceId = String(created.headers.location).replace('/i/', '');

    const paid = await app.inject({
      method: 'POST',
      url: `/dev/pay/${invoiceId}?confs=3`,
    });
    assert.equal(paid.statusCode, 200);
    await h.issuer.tick();
    const reveal = await app.inject({
      method: 'POST',
      url: `/i/${invoiceId}/reveal`,
    });
    assert.equal(reveal.statusCode, 200);

    const keyPage = await app.inject({
      method: 'GET',
      url: `/i/${invoiceId}`,
    });
    assert.match(keyPage.body, /Top up this key/);

    const topUpForm = await app.inject({
      method: 'GET',
      url: `/i/${invoiceId}/topup`,
    });
    assert.equal(topUpForm.statusCode, 200);
    assert.match(topUpForm.body, /Add credit to your key/);
    assert.match(topUpForm.body, /\$10\.00/);
    assert.match(topUpForm.body, /0\.075% Venice tax included/);
    assert.doesNotMatch(topUpForm.body, /id="secret"/);

    const tooSmall = await app.inject({
      method: 'POST',
      url: `/i/${invoiceId}/topup`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'usd=5',
    });
    assert.equal(tooSmall.statusCode, 400);
    assert.match(
      tooSmall.body,
      /Enter a top-up amount between \$10\.00 and \$50\.00\./,
    );

    const topUpCreated = await app.inject({
      method: 'POST',
      url: `/i/${invoiceId}/topup`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'usd=10',
    });
    assert.equal(topUpCreated.statusCode, 303);
    const topUpId = String(topUpCreated.headers.location).replace('/i/', '');
    assert.match(topUpId, /^[a-z2-7]{26}$/);
    assert.notEqual(topUpId, invoiceId);

    const topUpPage = await app.inject({
      method: 'GET',
      url: `/i/${topUpId}`,
    });
    assert.equal(topUpPage.statusCode, 200);
    assert.match(topUpPage.body, /Top-up invoice/);
    assert.match(topUpPage.body, /\$10\.00 top-up/);
    assert.match(topUpPage.body, /Awaiting payment/);

    const secondForm = await app.inject({
      method: 'GET',
      url: `/i/${invoiceId}/topup`,
    });
    assert.equal(secondForm.statusCode, 409);
    assert.match(secondForm.body, /already open/);

    const topUpPaid = await app.inject({
      method: 'POST',
      url: `/dev/pay/${topUpId}?confs=3`,
    });
    assert.equal(topUpPaid.statusCode, 200);
    assert.equal(
      (topUpPaid.json() as { status: { status: string } }).status.status,
      'issuing',
    );

    await h.issuer.tick();
    const appliedPage = await app.inject({
      method: 'GET',
      url: `/i/${topUpId}`,
    });
    assert.equal(appliedPage.statusCode, 200);
    assert.match(appliedPage.body, /Top-up applied/);
    assert.match(appliedPage.body, /\$20\.00/);
    assert.match(appliedPage.body, /Back to key/);

    const originalPage = await app.inject({
      method: 'GET',
      url: `/i/${invoiceId}`,
    });
    assert.match(originalPage.body, /<dt>Cap<\/dt><dd>\$20\.00<\/dd>/);

    const status = await app.inject({
      method: 'GET',
      url: `/i/${topUpId}/status`,
    });
    const statusBody = status.json() as { status: string; kind: string };
    assert.equal(statusBody.status, 'applied');
    assert.equal(statusBody.kind, 'topup');
  } finally {
    await app.close();
    h.close();
  }
});

test('a top-up page does not expose an unrevealed key invoice link', async () => {
  const { h, app } = await setup();
  try {
    const invoice = await h.invoices.create(1000);
    h.mockNavio.simulatePayment(invoice, invoice.nav_sats, 3);
    await h.issuer.tick();
    assert.equal(h.invoices.get(invoice.id)?.status, 'READY');

    const topUp = await h.invoices.createTopUp(invoice.id, 1000);
    const topUpPage = await app.inject({
      method: 'GET',
      url: `/i/${topUp.id}`,
    });
    assert.equal(topUpPage.statusCode, 200);
    assert.doesNotMatch(topUpPage.body, new RegExp(invoice.id));
    assert.doesNotMatch(topUpPage.body, /Key invoice/);

    h.keys.reveal(invoice.id);
    const revealedPage = await app.inject({
      method: 'GET',
      url: `/i/${topUp.id}`,
    });
    assert.match(revealedPage.body, new RegExp(invoice.id));
  } finally {
    await app.close();
    h.close();
  }
});

test('invoice creation rejects amounts below $10', async () => {
  const { h, app } = await setup();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'usd=5',
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.body, /Enter an amount between \$10\.00 and \$50\.00\./);
  } finally {
    await app.close();
    h.close();
  }
});

test('expired invoices stop showing payment instructions', async () => {
  const { h, app } = await setup();
  try {
    const invoice = await h.invoices.create(1000);
    h.db
      .prepare('UPDATE invoices SET payment_deadline = ? WHERE id = ?')
      .run(Date.now() - 1000, invoice.id);
    h.invoices.refreshInvoice(
      h.invoices.get(invoice.id)!,
      h.mockNavio.health().height,
    );

    const page = await app.inject({
      method: 'GET',
      url: `/i/${invoice.id}`,
    });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /No payment was detected/);
    assert.doesNotMatch(page.body, /Send exactly/);
    assert.doesNotMatch(page.body, /Copy address/);
    assert.doesNotMatch(page.body, /qr-wrap/);
  } finally {
    await app.close();
    h.close();
  }
});

test('confirming, issuing, unclaimed, and revoked pages use the right copy', async () => {
  const { h, app } = await setup();
  try {
    const invoice = await h.invoices.create(1000);
    const half = Math.floor(invoice.nav_sats / 2);
    h.mockNavio.simulatePayment(invoice, half, 1);
    h.mockNavio.simulatePayment(
      h.invoices.get(invoice.id)!,
      invoice.nav_sats - half,
      1,
    );

    const confirming = await app.inject({
      method: 'GET',
      url: `/i/${invoice.id}`,
    });
    assert.match(confirming.body, /Confirming/);
    assert.match(confirming.body, /Payment seen/);
    assert.doesNotMatch(confirming.body, /Send exactly/);
    assert.doesNotMatch(confirming.body, /qr-wrap/);

    h.db
      .prepare("UPDATE invoices SET status = 'ISSUING' WHERE id = ?")
      .run(invoice.id);
    const issuing = await app.inject({
      method: 'GET',
      url: `/i/${invoice.id}`,
    });
    assert.match(issuing.body, /Issuing key/);
    assert.match(issuing.body, /Creating your Venice key/);
    assert.doesNotMatch(issuing.body, /Send exactly/);
    assert.doesNotMatch(issuing.body, /qr-wrap/);

    h.db
      .prepare("UPDATE invoices SET status = 'PAID' WHERE id = ?")
      .run(invoice.id);
    await h.issuer.tick();
    h.db
      .prepare('UPDATE api_keys SET created_at = ? WHERE invoice_id = ?')
      .run(Date.now() - 8 * 24 * 60 * 60_000, invoice.id);
    await h.reconciler.tick();

    const unclaimed = await app.inject({
      method: 'GET',
      url: `/i/${invoice.id}`,
    });
    assert.match(unclaimed.body, /Key unclaimed/);
    assert.doesNotMatch(unclaimed.body, /Reissue key/);
    assert.match(unclaimed.body, /Self-service reissue is disabled|Contact/);

    const reissuePost = await app.inject({
      method: 'POST',
      url: `/i/${invoice.id}/reissue`,
    });
    assert.equal(reissuePost.statusCode, 404);

    h.db
      .prepare("UPDATE invoices SET status = 'REVOKED' WHERE id = ?")
      .run(invoice.id);
    const revoked = await app.inject({
      method: 'GET',
      url: `/i/${invoice.id}`,
    });
    assert.match(revoked.body, /Revoked/);
    assert.doesNotMatch(revoked.body, /Send exactly/);
  } finally {
    await app.close();
    h.close();
  }
});

test('cross-site POSTs are rejected when the browser sends an Origin', async () => {
  const { h, app } = await setup();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil.example',
      },
      payload: 'usd=10',
    });
    assert.equal(response.statusCode, 403);

    const crossSiteFetch = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'cross-site',
        origin: 'null',
      },
      payload: 'usd=10',
    });
    assert.equal(crossSiteFetch.statusCode, 403);

    const nullOriginWithoutFetchSite = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'null',
      },
      payload: 'usd=10',
    });
    assert.equal(nullOriginWithoutFetchSite.statusCode, 403);
  } finally {
    await app.close();
    h.close();
  }
});

test('same-origin form POSTs from no-referrer pages (Origin: null) are accepted', async () => {
  const { h, app } = await setup();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'null',
        'sec-fetch-site': 'same-origin',
      },
      payload: 'usd_cents=1000',
    });
    assert.equal(response.statusCode, 303);
    assert.match(String(response.headers.location), /^\/i\/[a-z2-7]{26}$/);
  } finally {
    await app.close();
    h.close();
  }
});

test('top-up guide accepts an invoice link or ID and redirects to the invoice', async () => {
  const { h, app } = await setup();
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'usd=10',
    });
    assert.equal(created.statusCode, 303);
    const invoiceId = String(created.headers.location).replace('/i/', '');

    const guide = await app.inject({ method: 'GET', url: '/topup' });
    assert.equal(guide.statusCode, 200);
    assert.match(guide.body, /Top up an existing key/);
    assert.match(guide.body, /action="\/topup"/);
    assert.match(guide.body, /Invoice link or invoice ID/);

    const byId = await app.inject({
      method: 'GET',
      url: `/topup?invoice=${invoiceId}`,
    });
    assert.equal(byId.statusCode, 302);
    assert.equal(byId.headers.location, `/i/${invoiceId}`);

    const link = `http://localhost:3000/i/${invoiceId}`;
    const byLink = await app.inject({
      method: 'GET',
      url: `/topup?invoice=${encodeURIComponent(link)}`,
    });
    assert.equal(byLink.statusCode, 302);
    assert.equal(byLink.headers.location, `/i/${invoiceId}`);

    const bad = await app.inject({
      method: 'GET',
      url: '/topup?invoice=not-an-invoice',
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /does not look like an invoice link or invoice ID/);
  } finally {
    await app.close();
    h.close();
  }
});

test('unknown invoice links return a 404 page', async () => {
  const { h, app } = await setup();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/i/aaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    assert.equal(response.statusCode, 404);
    assert.match(response.body, /Invoice not found/);
  } finally {
    await app.close();
    h.close();
  }
});

test('healthz hides operational details unless the health token is supplied', async () => {
  const { h, app } = await setup({ healthToken: 'health-secret' });
  try {
    const open = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(open.statusCode, 200);
    const openBody = open.json() as Record<string, unknown>;
    assert.equal(openBody.ok, true);
    assert.equal(openBody.mode, 'dry-run');
    assert.equal(openBody.navio, undefined);
    assert.equal(openBody.price, undefined);
    assert.equal(openBody.openInvoices, undefined);
    assert.equal(openBody.outstandingUsd, undefined);

    const wrong = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { authorization: 'Bearer wrong-token' },
    });
    const wrongBody = wrong.json() as Record<string, unknown>;
    assert.equal(wrongBody.navio, undefined);

    const detailed = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { authorization: 'Bearer health-secret' },
    });
    assert.equal(detailed.statusCode, 200);
    const detailedBody = detailed.json() as Record<string, unknown>;
    assert.equal(detailedBody.ok, true);
    assert.ok(detailedBody.price);
    assert.ok(detailedBody.navio);
    assert.equal(detailedBody.openInvoices, 0);
    assert.equal(detailedBody.outstandingUsd, '0.00');
  } finally {
    await app.close();
    h.close();
  }
});

test('healthz returns 503 when the live watcher is not ready', async () => {
  const { h, app } = await setup({ dryRun: false, healthToken: 'health-secret' });
  try {
    h.mockNavio.health = () => ({
      ready: false,
      height: 1000,
      lastBlockAt: Date.now() - 60_000,
      backend: 'mock',
      lastError: 'watcher offline',
    });
    const response = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { authorization: 'Bearer health-secret' },
    });
    assert.equal(response.statusCode, 503);
    const body = response.json() as {
      ok: boolean;
      navio?: { lastError: string };
    };
    assert.equal(body.ok, false);
    assert.equal(body.navio?.lastError, 'watcher offline');
  } finally {
    await app.close();
    h.close();
  }
});

test('feedback form is unavailable when no relay is configured', async () => {
  const { h, app } = await setup();
  try {
    const page = await app.inject({ method: 'GET', url: '/feedback' });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Feedback is not available right now/);
    const post = await app.inject({
      method: 'POST',
      url: '/feedback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'message=hello',
    });
    assert.equal(post.statusCode, 503);
  } finally {
    await app.close();
    h.close();
  }
});

test('feedback form forwards messages with the relay token and stores nothing', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const { h, app } = await setup(
    {
      feedbackUrl: 'http://monitor.onion/feedback',
      feedbackToken: 'feedback-secret',
    },
    {
      feedbackFetch: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return new Response('{"ok":true}', { status: 201 });
      },
    },
  );
  try {
    const page = await app.inject({ method: 'GET', url: '/feedback' });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Send feedback/);
    assert.match(page.body, /action="\/feedback"/);
    assert.match(page.body, /name="website"/);

    const sent = await app.inject({
      method: 'POST',
      url: '/feedback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'message=hello+there&contact=me%40example.invalid',
    });
    assert.equal(sent.statusCode, 303);
    assert.equal(sent.headers.location, '/feedback?sent=1');
    assert.equal(capturedUrl, 'http://monitor.onion/feedback');
    assert.equal(capturedInit?.method, 'POST');
    const headers = new Headers(capturedInit?.headers);
    assert.equal(headers.get('authorization'), 'Bearer feedback-secret');
    assert.equal(headers.get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      message: 'hello there',
      contact: 'me@example.invalid',
    });

    const thanks = await app.inject({
      method: 'GET',
      url: '/feedback?sent=1',
    });
    assert.equal(thanks.statusCode, 200);
    assert.match(thanks.body, /feedback was sent/);

    const privacy = await app.inject({ method: 'GET', url: '/privacy' });
    assert.match(privacy.body, /Feedback messages sent through this site/);
  } finally {
    await app.close();
    h.close();
  }
});

test('feedback validation, honeypot, and relay failures are handled safely', async () => {
  let calls = 0;
  let fail = false;
  let lastMessage = '';
  const { h, app } = await setup(
    {
      feedbackUrl: 'http://monitor.onion/feedback',
      feedbackToken: 'feedback-secret',
    },
    {
      feedbackFetch: async (_url, init) => {
        calls += 1;
        if (fail) throw new Error('relay unreachable');
        lastMessage = JSON.parse(String(init?.body)).message;
        return new Response('{"ok":true}', { status: 201 });
      },
    },
  );
  try {
    const longMessage = `${'line\n'.repeat(799)}end!!`;
    const long = await app.inject({
      method: 'POST',
      url: '/feedback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `message=${encodeURIComponent(longMessage)}`,
    });
    assert.equal(long.statusCode, 303);
    assert.equal(lastMessage.length, 4000);

    const empty = await app.inject({
      method: 'POST',
      url: '/feedback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'message=+++',
    });
    assert.equal(empty.statusCode, 400);
    assert.equal(calls, 1);

    const honeypot = await app.inject({
      method: 'POST',
      url: '/feedback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'message=spam&website=https://spam.example',
    });
    assert.equal(honeypot.statusCode, 303);
    assert.equal(calls, 1);

    fail = true;
    const failed = await app.inject({
      method: 'POST',
      url: '/feedback',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'message=keep+this+text&contact=return%40example.invalid',
    });
    assert.equal(failed.statusCode, 503);
    assert.match(failed.body, /Could not send feedback right now/);
    assert.match(failed.body, /keep this text/);
    assert.match(failed.body, /return@example.invalid/);
    assert.equal(calls, 2);
  } finally {
    await app.close();
    h.close();
  }
});
