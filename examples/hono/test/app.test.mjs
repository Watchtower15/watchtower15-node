import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Aggregator } from '@watchtower15/sdk';
import { FakeClient } from '@watchtower15/sdk/testing';
import { createApp, listen } from '../src/app.mjs';

test('counts an order and sends it when the server closes', async () => {
  const fake = new FakeClient();
  const metrics = new Aggregator({ client: fake, allowList: { 'orders.created': 'count' } });
  const app = createApp({ metrics });
  const direct = await app.request('/orders', { method: 'POST' });
  assert.equal(direct.status, 201);
  const { server, closed } = listen(app, metrics, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  const served = await fetch(`http://127.0.0.1:${server.address().port}/orders`, { method: 'POST' });
  assert.equal(served.status, 201);
  await new Promise((resolve) => server.close(resolve));
  await closed;
  fake.assertPushed();
});
