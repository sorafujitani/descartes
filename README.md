# Descartes

Descartes is a personal Markdown notebook for the web, mobile, and macOS. It saves your notes as plain Markdown files in a private GitHub repository you control.

<p>
  <img src="docs/images/descartes-macos.png" width="64%" alt="Descartes on macOS">
  <img src="docs/images/descartes-mobile.png" width="33%" alt="Descartes on mobile">
</p>

- Edit Markdown with live formatting for lists, tasks, code, and images.
- In the web app, paste or drop PNG, JPEG, or WebP images into a note, or use the image button. Each image is inserted at the caret while you keep typing. Large images are scaled down before upload.
- Notes save automatically. Use **⌘P** to find a note and **⌘K** to see all shortcuts. In the note finder, press **Tab** to also search note text.
- Recent notes open from a bounded local cache in the browser and Mac app, then refresh from the server.
- Both clients keep unconfirmed edits locally and offer recovery after an interruption. The browser uses site storage; the Mac stores owner-only files under Application Support, separated by API origin. Recovery is best effort, not a backup: very recent edits, oversized drafts, unavailable storage and clearing app data can prevent recovery. Use only on a trusted device.
- Install the web app on your phone from the browser menu. On iOS, use **Add to Home Screen**. The app needs a network connection.

## Folders

Open the note switcher with **⌘P** or the note title. Use the folder-plus button to create a folder. Select a folder to search within it, or **すべて** to search across folders. Use **← / →** in an empty search field or at the corresponding edge of the query to cycle through folders, and **↑ / ↓** to select notes. Enable **本文も検索** to include the note body. A new note (**⌘N**) uses the folder selected when it was created. To move the open note, choose **フォルダを変更** from the top-right **⌘** menu on Mac or the folder button on the web.

Folders have one level. Select a folder to delete it or a custom folder to rename it. Deleting a folder keeps its notes in **すべて** and leaves them unfiled. **メモ** shows all unfiled notes. If you delete **メモ**, use **フォルダなし** to remove a note from a folder. Create a folder named **メモ** to restore the filter.

Folder settings and assignments live in `docs/folders.json` in the private notebook repository. Moving a note keeps its ID, Markdown, image links and pins unchanged. Folders organize notes and have no effect on who can read them.

## Quick start

Use the Node.js version in [`.node-version`](.node-version) and pnpm 12.21.0. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev:demo
```

Open the local URL and start a note with `# Title` on the first line. The demo needs no accounts or secrets. It stores notes only in memory and loses them when it stops.

## Mac app

Requires macOS 14 or later and Xcode to build.

```sh
pnpm build:macos
```

Copy `apps/macos/dist/Descartes.app` to `~/Applications` and open it. The build is signed for local use only and is not notarized.

To pin or unpin an open note across the web and Mac apps, click the pin button, choose **File → ノートをピン留め**, or press **⌘⌥P**. Pinned notes appear at the top of the note switcher and search results.

To delete an open note, click the trash button to the right of **+**, choose **File → ノートを削除…**, or press **⌘⇧D**. The confirmation shows the note's title. Only **削除** deletes it.

Choose **View → Vimキーバインド** to enable Vim keys in the note editor. The setting is off by default and is remembered across launches. Notes open in Normal mode; press `i` to type, `Esc` to return to Normal, and `v`, `V`, or `Ctrl-V` to select text. Use `/` to search and `:w` or **⌘S** to save. Commands operate on the underlying Markdown; use the `Markdown記号を表示` button to see the source when needed. The web app and the note picker keep their usual keys.

This uses CodeMirror's Vim emulation, not a running Vim instance. It supports motions, operators, text objects, counts, registers, macros, and a subset of Ex commands. It does not load `.vimrc` or Vim plugins.

To try it without credentials, run `pnpm dev:demo --port 8788` in one terminal and launch the app from another:

```sh
open -n apps/macos/dist/Descartes.app --args --demo
```

## Self-host

A Cloudflare Worker serves the web app and API. GitHub holds the original notes and images. A Durable Object keeps a copy in its own SQLite storage for full-text search. The first searches after a deployment fill it from GitHub, and an hourly cron job picks up edits made outside the app.

### Configure access

1. Create a **separate private GitHub repository** with an initial commit. Create a fine-grained token for that repository only, with **Contents: Read and write** and **Metadata: Read**.
2. In Cloudflare Zero Trust, add GitHub as a login provider and create a self-hosted Access application for the entire notebook hostname. Allow only your account. Do not add a bypass policy.
3. Copy [`apps/web/.dev.vars.example`](apps/web/.dev.vars.example) to `apps/web/.dev.vars`. Set `GITHUB_REPOSITORY` to `owner/repo`, `GITHUB_TOKEN` to the token, `ACCESS_ISSUER` to your Zero Trust team URL, and `ACCESS_AUD` to the Access application's audience tag.

Never commit `.dev.vars` or put the GitHub token in either client. If your notes use a branch other than `main`, set it in [`apps/web/cloudflare.config.ts`](apps/web/cloudflare.config.ts).

### Deploy the Worker

From `apps/web`, run `pnpm exec cf auth login`. From the repository root, run the first deployment:

```sh
pnpm --filter @descartes/web install:browser
pnpm run deploy --secrets-file .dev.vars
```

For later deployments, run `pnpm run deploy` to keep the existing secrets. This command runs the deployment checks first. Use `pnpm deploy:check` for a dry run and `pnpm verify:deploy` to check the deployed build with your Mac Access credentials. Only serve the app behind Cloudflare Access.

Earlier versions kept the search index in a D1 database named `descartes-search`. The Worker no longer uses it. After you confirm that search works on the new deployment, you can delete it yourself: find its UUID with `pnpm exec cf d1 list`, then run `pnpm exec cf d1 delete <database-uuid>` from `apps/web`.

### Connect the Mac app

Create a Cloudflare Access service token and add it to a **Service Auth** policy for the notebook. Save the following as `~/.config/descartes/desktop-access.json`:

```json
{
  "origin": "https://notes.example.com",
  "client_id": "<Access service token ID>",
  "client_secret": "<Access service token secret>"
}
```

Use the notebook URL without a path. Run `chmod 600 ~/.config/descartes/desktop-access.json`. This file takes the Access service token, not the GitHub token.

## Development

See the [API contributor guide](apps/api/README.md) for an API-only setup, the HTTP contract and how to test changes without credentials.

| Path                                 | Code                                         |
| ------------------------------------ | -------------------------------------------- |
| [`apps/web`](apps/web)               | Web app and shared editor                    |
| [`apps/api`](apps/api)               | Worker API and GitHub storage                |
| [`apps/macos`](apps/macos)           | Native macOS app                             |
| [`packages/shared`](packages/shared) | Data types, API client, and editing commands |

| Command                | Purpose                                                                          |
| ---------------------- | -------------------------------------------------------------------------------- |
| `pnpm check:api`       | Check API types, formatting and lint, then run the API tests                     |
| `pnpm check`           | Check types, formatting, and lint                                                |
| `pnpm test`            | Run unit and integration tests                                                   |
| `pnpm storybook`       | Explore the UI with sample data                                                  |
| `pnpm test:storybook`  | Test the UI in Chromium and WebKit                                               |
| `pnpm test:production` | Test the production build locally                                                |
| `pnpm test:macos`      | Run Swift and embedded editor tests                                              |
| `pnpm bench:editor`    | Time embedded editor readiness, editing, cache hits and local filtering on macOS |

To inspect routes or send a request to the in-memory demo without starting a server, run from the repository root:

```sh
npx @hono/cli@1.0.0 routes apps/api/dev/demo.ts
npx @hono/cli@1.0.0 request /api/search apps/api/dev/demo.ts --runtime node --no-bindings
```

Run `node scripts/bench-api.mjs` from the repository root to measure API request time with stubbed storage and no network. Run it several times on the same machine when comparing branches; it does not measure Cloudflare or GitHub latency.

See the [Storybook guide](apps/web/.storybook/README.md) for browser test setup. For changes to editing behavior, add a case to [`tests/fixtures/editing-scenarios.json`](tests/fixtures/editing-scenarios.json).
