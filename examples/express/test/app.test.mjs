import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClient } from '@watchtower15/sdk/testing';
import { listen } from '../src/app.mjs';

test('counts an order and sends it when the server closes', async () => {
  const fake = new FakeClient();
  const { server, metrics } = listen(0, { client: fake });
  await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/orders`, { method: 'POST' });
  assert.equal(response.status, 201);
  await new Promise((resolve) => server.close(resolve));
  await metrics.close();
  fake.assertPushed();
  assert.equal(fake.pushedPoints().length, 1);
});
