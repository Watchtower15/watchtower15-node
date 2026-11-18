import Fastify from 'fastify';

/** Fastify's own pino, shipping to WatchTower15 through `@watchtower15/pino` as a second target (the token is `WT15_LOGS_TOKEN`). */
export function loggerOptions() {
  return {
    transport: {
      targets: [
        { target: 'pino/file', options: { destination: 1 } },
        { target: '@watchtower15/pino', options: { stream: 'orders-api' } },
      ],
    },
  };
}

/** One aggregator per process, closed on `onClose`: it sends what was counted. */
export function buildServer({ metrics, logger = loggerOptions() }) {
  const app = Fastify({ logger });
  app.addHook('onClose', async () => {
    await metrics.close();
  });
  app.post('/orders', async (_request, reply) => {
    metrics.increment('orders.created');
    return reply.code(201).send({ created: true });
  });
  return app;
}
