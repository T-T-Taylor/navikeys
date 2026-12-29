import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createLogger } from '../src/logger.js';
import { HttpVeniceAdmin } from '../src/services/venice.js';

test('Venice key create and cap update disable DIEM so the USD cap binds', async () => {
  const requests: Array<{
    method: string;
    url: string;
    body: Record<string, unknown>;
  }> = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ method: req.method ?? '', url: req.url ?? '', body });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/api_keys') {
        res.end(
          JSON.stringify({
            data: {
              id: 'key-1',
              apiKey: 'VENICE_INFERENCE_TEST_SECRET',
            },
          }),
        );
        return;
      }
      if (req.method === 'PATCH' && req.url === '/api_keys') {
        res.end(JSON.stringify({ data: { id: 'key-1' } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const venice = new HttpVeniceAdmin(
    {
      veniceAdminKey: 'admin-test-key',
      veniceApiBase: `http://127.0.0.1:${address.port}`,
    },
    createLogger('silent'),
  );

  try {
    const created = await venice.createInferenceKey({
      description: 'navikeys:test',
      usdCents: 1000,
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    });
    assert.deepEqual(created, {
      id: 'key-1',
      secret: 'VENICE_INFERENCE_TEST_SECRET',
    });

    await venice.updateKey('key-1', {
      usdCents: 2500,
      expiresAt: new Date('2028-01-01T00:00:00.000Z'),
    });

    assert.equal(requests.length, 2);
    const [createRequest, patchRequest] = requests;
    assert.ok(createRequest && patchRequest);
    assert.equal(createRequest.method, 'POST');
    assert.equal(createRequest.url, '/api_keys');
    assert.equal(createRequest.body.apiKeyType, 'INFERENCE');
    assert.equal(createRequest.body.limitPeriod, 'LIFETIME');
    assert.equal(
      createRequest.body.expiresAt,
      '2027-01-01T00:00:00.000Z',
    );
    assert.deepEqual(createRequest.body.consumptionLimit, {
      usd: 10,
      diem: 0,
    });

    assert.equal(patchRequest.method, 'PATCH');
    assert.equal(patchRequest.url, '/api_keys');
    assert.deepEqual(patchRequest.body, {
      id: 'key-1',
      consumptionLimit: { usd: 25, diem: 0 },
      expiresAt: '2028-01-01T00:00:00.000Z',
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
