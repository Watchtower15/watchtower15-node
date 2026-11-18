# @watchtower15/nestjs

A NestJS module (11 and 12) providing the client, a metrics aggregator behind an allow-list and a logger that ships to WatchTower15.

```sh
npm install @watchtower15/sdk @watchtower15/nestjs @nestjs/common @nestjs/core
```

```ts
@Module({
  imports: [WatchTower15Module.forRoot({ metrics: { allowList: { 'orders.created': 'count' } } })],
})
export class AppModule {}
```

Call `app.enableShutdownHooks()` so the module flushes at shutdown. `@watchtower15/nestjs/testing` has `WatchTower15Module.forTesting()`.

Guide: <https://developer.watchtower15.com/sdks/node/nestjs/>. The support policy of all four packages is in the [core package's README](https://github.com/watchtower15/watchtower15-node/blob/main/packages/sdk/README.md#support-policy): Node.js 22.12 and later, TypeScript 5.0 and later, ES modules and CommonJS.
