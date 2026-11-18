# WatchTower15 in fastify

```sh
npm install @watchtower15/sdk @watchtower15/pino
```

A small app showing the recommended shape: one client and one aggregator per process, an allow-list naming every key the app counts, and the aggregator
flushed when the server closes (or, in Next.js, with `after()`). Its test uses the fakes of `@watchtower15/sdk/testing`: `npm test`.

The full guide is on the developer site: <https://developer.watchtower15.com/sdks/node/>.
