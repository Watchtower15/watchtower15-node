# @watchtower15/winston

A winston transport that ships logs to WatchTower15.

```sh
npm install @watchtower15/sdk @watchtower15/winston winston
```

```ts
import winston from 'winston';
import { WatchTower15 } from '@watchtower15/sdk';
import { WatchTower15Transport } from '@watchtower15/winston';

const logger = winston.createLogger({
  transports: [new WatchTower15Transport({ client: WatchTower15.fromEnvironment(), stream: 'billing' })],
});
```

Guide: <https://developer.watchtower15.com/sdks/node/winston/>. The support policy of all four packages is in the [core package's README](https://github.com/watchtower15/watchtower15-node/blob/main/packages/sdk/README.md#support-policy): Node.js 22.12 and later, TypeScript 5.0 and later, ES modules and CommonJS.
