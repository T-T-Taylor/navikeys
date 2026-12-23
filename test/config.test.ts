import assert from 'node:assert/strict';
import test from 'node:test';
import { parseElectrumUrl } from '../src/config.js';

test('Electrum endpoints are WebSocket URLs', () => {
  assert.deepEqual(parseElectrumUrl('ws://127.0.0.1:50003'), {
    host: '127.0.0.1',
    port: 50003,
    ssl: false,
  });
  assert.deepEqual(parseElectrumUrl('wss://electrum.example:40004'), {
    host: 'electrum.example',
    port: 40004,
    ssl: true,
  });
  assert.deepEqual(parseElectrumUrl('ws://127.0.0.1'), {
    host: '127.0.0.1',
    port: 50003,
    ssl: false,
  });
  assert.deepEqual(parseElectrumUrl('wss://127.0.0.1'), {
    host: '127.0.0.1',
    port: 50004,
    ssl: true,
  });
});

test('raw Electrum TCP/SSL URLs are rejected with an explanation', () => {
  assert.throws(
    () => parseElectrumUrl('tcp://127.0.0.1:50001'),
    /WebSocket endpoint/,
  );
  assert.throws(
    () => parseElectrumUrl('ssl://127.0.0.1:50002'),
    /WebSocket endpoint/,
  );
});