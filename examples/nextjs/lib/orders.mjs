import { Aggregator, WatchTower15 } from '@watchtower15/sdk';

let shared;

/** One aggregator per process. */
function processMetrics() {
  shared ??= new Aggregator({ client: WatchTower15.fromEnvironment(), allowList: { 'orders.created': 'count' } });
  return shared;
}

/**
 * The route handler, with `after()` flushing what was counted once the response is sent. `after` and `metrics` can be given, as the test does.
 */
export function createHandler({ after, metrics = processMetrics() }) {
  return async function POST() {
    metrics.increment('orders.created');
    after(() => metrics.flush({ final: true }));
    return Response.json({ created: true }, { status: 201 });
  };
}
