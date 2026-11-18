# @watchtower15/pino

A pino transport that ships logs to WatchTower15, with `WT15_LOGS_TOKEN` read from the environment. It runs in pino's worker thread.

```sh
npm install @watchtower15/sdk @watchtower15/pino pino
```

```ts
import pino from 'pino';

const logger = pino(
  { name: 'billing' },
  pino.transport({
    targets: [
      { target: 'pino/file', options: { destination: 1 } },
      { target: '@watchtower15/pino', options: { stream: 'billing' } },
    ],
  }),
);
```

Guide: <https://developer.watchtower15.com/sdks/node/pino/>. The support policy of all four packages is in the [core package's README](https://github.com/watchtower15/watchtower15-node/blob/main/packages/sdk/README.md#support-policy): Node.js 22.12 and later, TypeScript 5.0 and later, ES modules and CommonJS.
