import { serve } from '@hono/node-server';
import { Hono } from 'hono';

/** The routes. `metrics` is an Aggregator with an allow-list naming every key the app counts. */
export function createApp({ metrics }) {
  const app = new Hono();
  app.post('/orders', (c) => {
    metrics.increment('orders.created');
    return c.json({ created: true }, 201);
  });
  return app;
}

/**
 * On Node `@hono/node-server` gives the app no execution context, so `c.executionCtx.waitUntil()` is not the form here: the aggregator is closed when the
 * server closes, as in the Express recipe. On Workers, `c.executionCtx.waitUntil(metrics.flush({ final: true }))` is the form.
 */
export function listen(app, metrics, port) {
  const server = serve({ fetch: app.fetch, port });
  const closed = new Promise((resolve) => {
    server.on('close', () => {
      void metrics.close().then(resolve);
    });
  });
  return { server, closed };
}
