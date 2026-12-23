import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../src/db/index.js';
import {
  PriceUnavailableError,
  PricingService,
} from '../src/services/pricing.js';

function okResponse(usd: number, markUsd = usd): Response {
  return new Response(
    JSON.stringify([
      {
        universe: [{ name: '@868', tokens: [1022, 0], index: 868 }],
        tokens: [
          { name: 'USDC', index: 0, fullName: null },
          { name: 'NAV', index: 1022, fullName: 'Navio' },
        ],
      },
      [
        {
          coin: '@868',
          midPx: String(usd),
          markPx: String(markUsd),
          dayNtlVlm: '100.0',
        },
      ],
    ]),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}

test('quote applies the volatility buffer and tax in the safe direction', () => {
  const db = openDb(':memory:');
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
  });

  // $5 at $0.05/NAV is 100 NAV before the 8% buffer, so the buffered charge
  // is 108.69565218 NAV. The 0.075% tax (7.5 bps) takes it to 108.77717392 NAV.
  const quote = pricing.quote(500, 0.05);
  assert.equal(quote.requiredSats, 10_877_717_392);
  assert.equal(quote.bufferBps, 800);
  assert.equal(quote.taxBps, 7.5);
  db.close();
});

test('zero tax preserves the pre-tax quote', () => {
  const db = openDb(':memory:');
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 0,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
  });

  const quote = pricing.quote(500, 0.05);
  assert.equal(quote.requiredSats, 10_869_565_218);
  assert.equal(quote.taxBps, 0);
  db.close();
});

test('fresh Hyperliquid quote is cached and stored', async () => {
  const db = openDb(':memory:');
  let calls = 0;
  const requests: Array<{ url: string; body: unknown }> = [];
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
    fetchImpl: async (input, init) => {
      calls += 1;
      requests.push({
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return okResponse(0.05);
    },
  });

  const first = await pricing.getFreshRate();
  const second = await pricing.getFreshRate();
  assert.equal(first.navUsd, 0.05);
  assert.equal(first.source, 'hyperliquid');
  assert.equal(second.navUsd, 0.05);
  assert.equal(calls, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, 'https://api.hyperliquid.xyz/info');
  assert.deepEqual(requests[0]?.body, { type: 'spotMetaAndAssetCtxs' });
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM price_quotes')
    .get() as { count: number };
  assert.equal(row.count, 1);
  db.close();
});

test('stale stored quote is used during a short outage', async () => {
  const db = openDb(':memory:');
  let now = 1_700_000_000_000;
  let fail = false;
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
    now: () => now,
    fetchImpl: async () => {
      if (fail) throw new Error('network down');
      return okResponse(0.05);
    },
  });

  await pricing.getFreshRate();
  now += 120_000;
  fail = true;
  const cached = await pricing.getRate();
  assert.equal(cached.navUsd, 0.05);
  assert.equal(cached.source, 'hyperliquid (stored)');
  db.close();
});

test('quotes older than the stale window are refused', async () => {
  const db = openDb(':memory:');
  let now = 1_700_000_000_000;
  let fail = false;
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
    now: () => now,
    fetchImpl: async () => {
      if (fail) throw new Error('network down');
      return okResponse(0.05);
    },
  });

  await pricing.getFreshRate();
  now += 700_000;
  fail = true;
  await assert.rejects(
    () => pricing.getFreshRate(),
    (error: unknown) =>
      error instanceof PriceUnavailableError && /unavailable|stale/.test(error.message),
  );
  assert.equal(pricing.status().stale, true);
  db.close();
});

test('invalid upstream price is rejected', async () => {
  const db = openDb(':memory:');
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
    fetchImpl: async () => okResponse(0),
  });

  await assert.rejects(
    () => pricing.getFreshRate(),
    (error: unknown) => error instanceof PriceUnavailableError,
  );
  db.close();
});

test('concurrent price requests share one upstream fetch', async () => {
  const db = openDb(':memory:');
  let calls = 0;
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
    fetchImpl: async () => {
      calls += 1;
      return pending;
    },
  });

  const first = pricing.getFreshRate();
  const second = pricing.getFreshRate();
  release(okResponse(0.05));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.navUsd, 0.05);
  assert.equal(b.navUsd, 0.05);

  // Once cached, a later call does not reach the upstream again.
  await pricing.getRate();
  assert.equal(calls, 1);
  db.close();
});

test('mid/mark price deviation is rejected', async () => {
  const db = openDb(':memory:');
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
    fetchImpl: async () => okResponse(0.05, 0.10),
  });

  await assert.rejects(
    () => pricing.getFreshRate(),
    (error: unknown) =>
      error instanceof PriceUnavailableError && /deviation/.test(error.message),
  );
  db.close();
});

test('sudden price jump falls back to the stored quote, then pauses until stale', async () => {
  const db = openDb(':memory:');
  let now = 1_700_000_000_000;
  let price = 0.05;
  const pricing = new PricingService(db, {
    bufferBps: 800,
    taxBps: 7.5,
    cacheSeconds: 60,
    staleSeconds: 600,
    dryRun: false,
    now: () => now,
    fetchImpl: async () => okResponse(price),
  });

  assert.equal((await pricing.getFreshRate()).navUsd, 0.05);
  now += 120_000;
  price = 0.10;
  const fallback = await pricing.getRate();
  assert.equal(fallback.navUsd, 0.05);
  assert.equal(fallback.source, 'hyperliquid (stored)');
  assert.match(pricing.status().lastError ?? '', /moved/);

  // Once the old quote is older than the stale window, the step guard can no
  // longer compare against it and sales remain paused until a sane quote lands.
  now += 600_000;
  const recovered = await pricing.getFreshRate();
  assert.equal(recovered.navUsd, 0.10);
  assert.equal(recovered.source, 'hyperliquid');
  db.close();
});
