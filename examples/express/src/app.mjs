import express from 'express';
import { Aggregator, WatchTower15 } from '@watchtower15/sdk';

/**
 * One client and one aggregator per process. The allow-list names every key the app counts: a key not listed is never counted.
 * `client` and `metrics` can be given, as a test does with the fakes of `@watchtower15/sdk/testing`.
 */
export function createApp({
  client = WatchTower15.fromEnvironment(),
  metrics = new Aggregator({ client, allowList: { 'orders.created': 'count' } }),
} = {}) {
  const app = express();
  app.post('/orders', (_req, res) => {
    metrics.increment('orders.created');
    res.status(201).json({ created: true });
  });
  return { app, client, metrics };
}

/** Starts the server; closing it closes the aggregator, which sends what was counted. */
export function listen(port, options) {
  const { app, metrics } = createApp(options);
  const server = app.listen(port);
  const closed = new Promise((resolve) => {
    server.on('close', () => {
      void metrics.close().then(resolve);
    });
  });
  return { server, metrics, closed };
}
