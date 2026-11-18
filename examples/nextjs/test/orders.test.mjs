import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Aggregator } from '@watchtower15/sdk';
import { FakeClient } from '@watchtower15/sdk/testing';
import { createHandler } from '../lib/orders.mjs';

test('counts an order and flushes with after()', async () => {
  const fake = new FakeClient();
  const metrics = new Aggregator({ client: fake, allowList: { 'orders.created': 'count' } });
  const scheduled = [];
  const POST = createHandler({ after: (task) => scheduled.push(task), metrics });
  const response = await POST();
  assert.equal(response.status, 201);
  assert.equal(scheduled.length, 1);
  await Promise.all(scheduled.map((task) => task()));
  fake.assertPushed();
  assert.equal(fake.pushedPoints().length, 1);
  await metrics.close();
});
