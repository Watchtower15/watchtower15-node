# @watchtower15/sdk

The official WatchTower15 SDK for Node.js: the REST API, custom-metric and log ingest, a metrics aggregator, a log shipper and test fakes. It has no runtime
dependency and ships ES modules and CommonJS with TypeScript declarations.

```sh
npm install @watchtower15/sdk
```

```ts
import { WatchTower15 } from '@watchtower15/sdk';

const wt15 = WatchTower15.fromEnvironment({ appInfo: 'billing/2.4.1' });
const me = await wt15.me();
for await (const server of wt15.servers.list({ per_page: 100 })) {
  console.log(server.name, server.health_status);
}
```

## Credentials

Three, each created in the WatchTower15 console and read from the environment by `fromEnvironment()`: an **API key** for the REST API (`WT15_API_KEY`), a **metric source
token** for custom metrics (`WT15_METRICS_TOKEN`) and a **log source token** for logs (`WT15_LOGS_TOKEN`). `WT15_API_URL` and `WT15_INGEST_URL` override the hosts.
The constructor reads no environment. A credential in another credential's slot is refused, naming what it is.

## What is in the package

`WatchTower15` (one method per API operation, `me()` and `request()` for a newer one, `for await` over lists), `Aggregator` (counts and gauges, sent as custom metrics),
`Logger` and `LogShipper` (logs), the error classes, `CredentialFormat`, and `@watchtower15/sdk/testing` (`FakeClient`, `MockFetch`, `FakeAggregator`). `npx @watchtower15/sdk test`
checks the credentials in your environment.

The other packages: `@watchtower15/pino` and `@watchtower15/winston` (log transports), `@watchtower15/nestjs` (a NestJS module). Guides and the reference are on the
developer site: <https://developer.watchtower15.com/sdks/node/>.

## Paging

A list method answers a `Page`: `data`, `total` and `meta`, `hasNextPage()` and `getNextPage()`, and `for await` walks every item of every page, fetching the next
page only when it reaches it. Most lists page by number: a page carries `currentPage`, `perPage` and `lastPage`, and the next one is asked for with `page`, the same
params kept (`per_page` sets the page size; `limit` is the same). Log search and a service's scans and runs page by time: a page carries `nextCursor`, sent back as
`cursor`. `hasNextPage()`, `getNextPage()` and `for await` follow whichever form the answer has.

### Paging in 1.0.2

The API's page lists moved from `cursor` and `next_cursor` to `page` and `per_page`, and answer `current_page`, `per_page`, `last_page` and `total`; log search and a
service's scans and runs keep their cursor. 1.0.2 reads both forms, and `Page` gains `currentPage`, `perPage` and `lastPage`. The list methods' params lose
`cursor` and gain `page` and `per_page`. 1.0.1 and older see no `next_cursor` on a page list and stop after their first page, without an error: upgrade. WatchTower15 ships
this as a patch, although the policy below makes a change to the params a major release, because the API changed its lists.

## Support policy

- **Node.js.** Every Node.js LTS line from 22.12 is supported until its own end of life (nodejs.org's schedule). Dropping one is a minor release, announced in the
  release before it. A new LTS line joins the tested matrix by the time it enters Active LTS.
- **TypeScript.** Types work with TypeScript 5.0 and later under `nodenext` and `bundler` resolution, and under `node10`, the default of a `"module": "commonjs"`
  project before TypeScript 6; tested with 5.0, 6 and 7.0. Raising that floor is a minor release announced one release ahead. ES modules and CommonJS are both
  published. The declarations name `fetch`, `Response`, `Headers` and `AbortSignal`: a project needs `@types/node` (or the DOM lib) for them.
- **Frameworks.** NestJS 11 and 12 (`@watchtower15/nestjs`); pino 9 and 10 and winston 3 (`@watchtower15/pino`, `@watchtower15/winston`); Express 5, Fastify 5, Hono 4
  and Next.js 16 as documented recipes. A version is dropped in the first minor release after its own support ends.
- **Versions.** Semantic Versioning, independent of the API's `v1`. A new API operation is a minor release; a change that breaks the SDK's own signatures or types is
  a major one, and a generated type's name never changes. All four packages are released together, at one version.
- **Tested.** Each package with its corners, as `make sdk-tests LANG=node` runs them:

  | Package                                        | Node           | Line                                                     |
  | ---------------------------------------------- | -------------- | -------------------------------------------------------- |
  | `@watchtower15/sdk`                            | 22.12.0 and 26 | the unit suite, the type fixtures, the conformance suite |
  | `@watchtower15/nestjs`                         | 22.12.0 and 26 | NestJS 11 (lowest patch) and NestJS 12 (newest)          |
  | `@watchtower15/pino`                           | 22.12.0 and 26 | pino 9 (lowest patch) and the newest                     |
  | `@watchtower15/winston`                        | 22.12.0 and 26 | winston 3.0.0 and the newest                             |
  | the Express, Fastify, Hono and Next.js recipes | 24             | the framework versions their locks pin                   |

- **Other runtimes.** Bun, Deno and Cloudflare Workers are expected to work (the core uses `fetch` and Web Crypto) and are not tested; browsers are refused unless
  `dangerouslyAllowBrowser` is set.
- **Security fixes** ship in the newest minor as a patch release at once; report a vulnerability to the address in `SECURITY.md`.

## Security

See `SECURITY.md`. The SDK never writes a credential to a log, an error or an inspection of itself.
