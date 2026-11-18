import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Aggregator } from '@watchtower15/sdk';
import { FakeClient } from '@watchtower15/sdk/testing';
import { buildServer, loggerOptions } from '../src/app.mjs';

test('counts an order and sends it when the server closes', async () => {
  const fake = new FakeClient();
  const metrics = new Aggregator({ client: fake, allowList: { 'orders.created': 'count' } });
  const app = buildServer({ metrics, logger: false });
  const response = await app.inject({ method: 'POST', url: '/orders' });
  assert.equal(response.statusCode, 201);
  await app.close();
  fake.assertPushed();
  assert.equal(fake.pushedPoints().length, 1);
});

test("ships Fastify's own pino to WatchTower15 as a target", () => {
  const targets = loggerOptions().transport.targets.map((t) => t.target);
  assert.deepEqual(targets, ['pino/file', '@watchtower15/pino']);
});
