# Descartes API

Hono serves the notebook API on Cloudflare Workers. GitHub holds the Markdown and images. A Durable Object coordinates writes to one notebook and keeps a rebuildable search index in SQLite.

## Run the checks

Use the Node version in [`.node-version`](../../.node-version) and the pnpm version in [`package.json`](../../package.json). Run these commands at the repository root. The tests need no token, Cloudflare account, browser or live GitHub repository.

```sh
pnpm --filter descartes --filter @descartes/api... install --frozen-lockfile
pnpm check:api
```

[CI](../../.github/workflows/api.yml) runs the same checks on pull requests and pushes to main. The API [TypeScript configuration](tsconfig.json) covers the Worker, demo and tests. The root [Vite+ configuration](../../vite.config.ts) defines Oxfmt formatting, API-specific Oxlint rules, test discovery and the Node substitute for `cloudflare:workers`.

| Command                                  | Use                                                      |
| ---------------------------------------- | -------------------------------------------------------- |
| `pnpm check:api`                         | Check types, formatting and lint, then run all API tests |
| `pnpm lint:api`                          | Run Oxlint with type information and fail on warnings    |
| `pnpm exec vp fmt --write apps/api`      | Format API files                                         |
| `pnpm test:api`                          | Run the API suite, including both local workerd tests    |
| `pnpm test apps/api/tests/http.test.ts`  | Run a single file                                        |
| `pnpm exec vp test watch apps/api/tests` | Rerun affected tests while editing                       |

To try the API manually, follow the [full workspace quick start](../../README.md#quick-start) and use the URL printed by `pnpm dev:demo`. The demo only serves loopback hosts. Its data disappears when the process stops.

```sh
# Replace the port if the demo printed a different one.
curl -i http://127.0.0.1:8788/api/docs \
  -H 'Content-Type: application/json' \
  -H 'X-Descartes-Write: 1' \
  --data '{"markdown":"# First note\nHello"}'
```

## Request flow

1. [The Worker](src/index.ts) verifies Cloudflare Access and resolves a notebook. The [demo](dev/demo.ts) injects an in-memory repository into the same [Hono routes](src/routes.ts).
2. [Middleware](src/api-middleware.ts) checks repository privacy. Reads may run concurrently with that check. Writes wait for a fresh confirmation and require `X-Descartes-Write: 1`. If present, `Origin` must match the request origin.
3. [Document routes](src/documents.ts) and [asset routes](src/assets.ts) validate input before calling the [repository interface](src/repository.ts). Return only client-safe messages through `fail`. Keep titles, content, paths, queries, credentials and upstream error text out of logs.
4. [Notebook](src/notebook.ts) shares one [GitHub adapter](src/github.ts) per repository, branch and token. Keep all branch writes on its queue. [The client](src/github/client.ts) handles GitHub requests, [the tree](src/github/tree.ts) tracks versions, [blob reads](src/github/blobs.ts) batch note bodies and [pins](src/github/pins.ts) manage the pin file.
5. [SearchIndex](src/search-index.ts) stores derived data by blob SHA. [Index access](src/github/index-access.ts) backs off after storage failures. An index failure must never turn a successful GitHub commit into a failed save.

## HTTP contract

All paths below start with `/api`. Errors return JSON with an `error` string. A document ID is a UUID. Use the latest returned `sha` for edits and deletion. On a 409 conflict, preserve the local draft and reload the note before retrying.

| Method and path     | Input                                                  | Success                                               |
| ------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| `GET /docs`         | Optional `cursor` and `If-None-Match`                  | Page of titles, or 304 for an unchanged complete list |
| `GET /search`       | `q` up to 200 characters and optional `cursor`         | Page of ranked results                                |
| `GET /docs/:id`     | Document ID                                            | Document with Markdown and SHA                        |
| `POST /docs`        | JSON with `markdown` starting with a level-one heading | 201 with the new document                             |
| `PUT /docs/:id`     | JSON with `markdown` and `sha`                         | Updated document                                      |
| `PUT /docs/:id/pin` | JSON with boolean `pinned`                             | ID and pin state                                      |
| `DELETE /docs/:id`  | JSON with `sha`                                        | `{"deleted":true}`                                    |
| `POST /assets`      | Raw PNG, JPEG or WebP up to 4 MiB                      | 201 with a relative path                              |
| `GET /assets/:name` | UUID filename with `.png`, `.jpg` or `.webp`           | Image bytes                                           |

The JSON body limit is 768 KiB for note writes and 256 bytes for pin and delete requests. Follow `next` until it is `null`, even on an empty page. The [shared client](../../packages/shared/src) handles pagination and cancellation.

## Where to add tests

- For request validation and response headers, use [HTTP tests](tests/http.test.ts) with the real middleware and a fresh demo store. For a new repository method, update both adapters and the Durable Object forwarding methods.
- For GitHub behavior, inject a fake transport and clock as in [the adapter tests](tests/github.test.ts). Cover conflicts, retries and the number of upstream calls. [Index tests](tests/github-index.test.ts) also exercise the SQL with an in-memory Node SQLite database.
- For runtime behavior, use [the local workerd harness](tests/workerd.ts). [RPC tests](tests/notebook.integration.test.ts) cross the Worker to Durable Object boundary. [SQLite tests](tests/search-index.integration.test.ts) cover full-text search and object restarts. Keep the harness compatibility date aligned with [the deployment configuration](../web/cloudflare.config.ts).
