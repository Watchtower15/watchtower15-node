# watchtower15-node

The WatchTower15 SDK for Node.js: four packages, one version.

| Package                                     | What it is                                                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [`@watchtower15/sdk`](packages/sdk)         | the REST API, custom-metric and log ingest, the aggregator, the log shipper, test fakes, `npx @watchtower15/sdk test` |
| [`@watchtower15/pino`](packages/pino)       | a pino transport                                                                                                      |
| [`@watchtower15/winston`](packages/winston) | a winston transport                                                                                                   |
| [`@watchtower15/nestjs`](packages/nestjs)   | a NestJS module                                                                                                       |

```sh
npm install @watchtower15/sdk
```

`examples/` holds a small tested app for Express, Fastify, Hono and Next.js. Guides: <https://developer.watchtower15.com/sdks/node/>.

**Read-only split: pull requests are not accepted.** This repository is split from a private monorepo on each published release; a change made here would be overwritten.
Report a problem by email to contact@watchtower15.com.

## Paging in 1.0.2

The API's page lists moved from `cursor` and `next_cursor` to `page` and `per_page` (log search and a service's scans and runs keep their cursor). 1.0.2 of the four
packages reads both forms: `Page` gains `currentPage`, `perPage` and `lastPage`, and `getNextPage()` and `for await` ask for the next page by `page` on a page list.
`@watchtower15/sdk` 1.0.1 and older stop after the first page of a page list, without an error: upgrade. It ships as a patch, although the policy below makes the params'
change a major release, because the API changed its lists.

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

## Changes in 1.0.8

1.0.8 follows the public API's listing and search standard: `domains` loses its `registrar` filter, the Audit list takes `search`, and every `search`
is 3 characters or more. All four packages move to 1.0.8; the `@watchtower15/sdk` range of `pino`, `winston` and `nestjs` stays `^1.0.0`.

## Changes in 1.0.7

1.0.7 follows the public API's retirement of the single-check path: a Service is judged on its runs alone, and the fields and the
endpoint that served the old check results are gone. WatchTower15 chose to ship the removals as a patch, although the policy above
makes such a change a major release, because the API removed them and 1.0.6's Services types no longer described a Service or a
test run. All four packages move to 1.0.7; the `@watchtower15/sdk` range of `pino`, `winston` and `nestjs` stays `^1.0.0`.

- **Removed.** `services.scans()` (`GET /v1/services/{service_uuid}/scans`), the `ServicesScansItem` model and the `ServicesScansType`
  enum. `latest_reachability` and `latest_response` (and their `Services…LatestReachability` and `Services…LatestResponse` types)
  are gone from every Service type. `result` (the `Services…TestRunsStartNewResult`, `…StartSavedResult` and `…ViewResult` types) is
  gone from a test run. `with_parameters` is gone from `services.collectorPreview()`'s body, and `path` from the Services run
  list's `meta`.
- **Changed.** A Service carries `last_run` instead: `at`, `duration_ms`, `verdict` (`failing`, `passing`, `pending` or `refused`),
  `failed_reason`, `failed_reason_text` and `failed_step` (`name`, `position`, `uuid`).
- **Added.** `free`, a new value of the `AccountType` enum (the organisation's billing source: the Free plan).
- **Nothing else changes.** The release adds no operation and no other field, and every other type reads as in 1.0.6.

## What becomes public

This folder's whole history: its commit subjects and their authors, in the public repository `watchtower15/watchtower15-node`.
