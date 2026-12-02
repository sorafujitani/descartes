# Descartes

Descartes is a Markdown notebook for one user. It has three clients:

- A web app.
- A mobile app. This is the web app, installed as a PWA. It needs a network connection.
- A macOS app. This is a native window around the same editor as the web app.

<p>
  <img src="docs/images/descartes-macos.png" width="64%" alt="Descartes on macOS showing a Markdown note with a bulleted list, a code block, a checklist, and an embedded image">
  <img src="docs/images/descartes-mobile.png" width="33%" alt="The same Markdown note in Descartes on mobile">
</p>

One Cloudflare Worker serves the web app and the API. The API requires authentication.

The notes are in a **separate private GitHub repository**. This repository contains ordinary Markdown files and screenshots. It is the only source of truth.

A **D1/FTS5 search index** is optional. It keeps a copy of the note text. Thus, after a restart, the Worker does not read unchanged notes from GitHub again. You can delete and rebuild this index at any time. The notebook also operates without it.

## Quick start

Use the demo to try the app. The demo does not need a GitHub account or a Cloudflare account.

1. Install the Node.js version that `.node-version` specifies.
2. Install pnpm 12.21.0.
3. Go to the workspace root.
4. Install the dependencies:

   ```sh
   pnpm install --frozen-lockfile
   ```

5. Start the demo:

   ```sh
   pnpm dev:demo
   ```

6. Open the local address that `cf dev` shows.
7. Write a note. Start the first line with `# Title`. The app saves the note automatically.

> **WARNING:** Do not keep real notes in the demo. The demo Worker keeps all data in memory and loses the data when it stops. It accepts connections only from the loopback address. It sends no requests to GitHub.

## Workspace

| Path              | Contents                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `apps/web`        | React PWA, CodeMirror editor, ⌘P note switcher, Storybook and Cloudflare configuration     |
| `apps/api`        | Hono HTTP routes, Access JWT verification, repository interface and GitHub storage adapter |
| `apps/macos`      | Native Mac app (SwiftUI/AppKit). It shows the web editor in a WKWebView.                   |
| `packages/shared` | Document types, title rule, API client and the editing commands that the two clients share |

## Commands

Use the Vite+ CLI in the workspace. Do not use a global version. Vite+ sets the versions of Vite, Rolldown, Vitest, Oxlint and Oxfmt. The root `vite.config.ts` configures the checks and tests. The web package adds the React and Cloudflare plugins.

| Command                  | Function                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `pnpm exec vp toolchain` | Shows the tool versions that Vite+ uses                                                                    |
| `pnpm fmt`               | Formats the files                                                                                          |
| `pnpm check`             | Checks TypeScript, format and lint                                                                         |
| `pnpm test`              | Runs the Vitest tests. You do not need a GitHub or Cloudflare account.                                     |
| `pnpm build`             | Builds the production Worker and the web app                                                               |
| `pnpm build:macos`       | macOS only. Builds a locally signed app at `apps/macos/dist/Descartes.app`.                                |
| `pnpm test:macos`        | Builds the editor page, then runs the Swift tests                                                          |
| `pnpm storybook`         | Starts the UI catalogue. It uses no secrets and no private notes.                                          |
| `pnpm test:storybook`    | Runs interaction and layout tests in real Chromium and WebKit, at mobile/desktop widths                    |
| `pnpm test:production`   | Tests the built app with the real CSP headers in Chromium, without a network                               |
| `pnpm bench:search`      | Compares cold search times with local SQLite. These are not production times.                              |
| `pnpm gate:deploy`       | Runs all checks and tests that a deployment requires                                                       |
| `pnpm deploy:check`      | Runs the gate, then `cf deploy --dry-run`                                                                  |
| `pnpm run deploy`        | Runs the gate, then deploys to production                                                                  |
| `pnpm verify:deploy`     | Compares the deployed app with the local build (see [Measure the deployed app](#measure-the-deployed-app)) |

> **NOTE:** Type `pnpm run deploy`, not `pnpm deploy`. `pnpm deploy` is a different, built-in pnpm command.

## Connect your private notebook

Do these procedures in sequence.

### Prepare the GitHub repository

1. Make a **separate private repository**.
2. Make one commit on the `main` branch. A README commit is sufficient.
3. Make a fine-grained GitHub token for the Worker. Give it access to this repository only.
4. Give the token these permissions: **Contents: Read and write** and **Metadata: Read**.

> **WARNING:** Do not put the GitHub token in the web app or in the Mac app. Only the Worker uses this token.

### Configure Cloudflare Access

1. In Cloudflare Zero Trust, add GitHub as an identity provider.
2. Make a **self-hosted Access application**. Make it cover all of the notebook hostname.
3. Add an **Allow** policy. Include only your own account or email address.
4. Make a service token for the Mac app.
5. Add a **Service Auth** policy for this service token.

> **WARNING:** Do not add a bypass policy or a policy for all users. These policies give other persons access to your notes.

Access controls the login. The Worker also verifies the JWT of each API request. It verifies the signature, the issuer, the audience and the expiry time.

### Set the Worker secrets

1. Copy `apps/web/.dev.vars.example` to `apps/web/.dev.vars`.
2. In `apps/web/.dev.vars`, set these values:

   | Name                | Value                                                                          |
   | ------------------- | ------------------------------------------------------------------------------ |
   | `GITHUB_REPOSITORY` | `owner/repo`                                                                   |
   | `GITHUB_TOKEN`      | The token from [Prepare the GitHub repository](#prepare-the-github-repository) |
   | `ACCESS_ISSUER`     | The HTTPS origin of your Zero Trust team                                       |
   | `ACCESS_AUD`        | The audience tag of the Access application                                     |

3. If you use a branch other than `main`, change it in `apps/web/cloudflare.config.ts`.

> **WARNING:** Do not commit `.dev.vars` or other secrets. Git ignores `.dev.vars*` files, but make sure before each commit.

### Deploy the Worker

1. Go to `apps/web`.
2. Log in to Cloudflare:

   ```sh
   pnpm exec cf auth login
   ```

3. Go to the workspace root.
4. For the first deployment, deploy and upload the secrets:

   ```sh
   pnpm run deploy --secrets-file .dev.vars
   ```

5. For each subsequent deployment, deploy and keep the current secrets:

   ```sh
   pnpm run deploy
   ```

The deployment script runs all checks and tests before it calls Cloudflare.

> **WARNING:** Publish the Worker only behind the Access application.

> **NOTE:** `pnpm dev` with real data also requires a valid Access assertion for each API request. For local work without authentication, use the demo.

### Connect the Mac app

1. Make the file `~/.config/descartes/desktop-access.json` with this content:

   ```json
   {
     "origin": "https://notes.example.com",
     "client_id": "<Access service token client ID>",
     "client_secret": "<Access service token client secret>"
   }
   ```

   `origin` is the HTTPS origin of the Worker, without a path.

2. Set the file permissions:

   ```sh
   chmod 600 ~/.config/descartes/desktop-access.json
   ```

> **CAUTION:** Put the Access service token in this file. Do not put the GitHub token in it.

The API client does not follow redirects. Thus, it cannot send the credentials to a different server.

## Editor

The web app and the Mac app use the same CodeMirror editor (`apps/web/src/NoteView.tsx`) and the same editing commands (`packages/shared/src/edit.ts`). Thus, editing is the same on the two clients.

### Behavior

- Each note is one document. You can click and type in it, and select and paste across paragraphs. There is one undo history.
- There is no separate preview. The editor shows the formatted note. It shows the Markdown syntax only near the caret.
- The editor keeps the Markdown as text. It does not make the text again from blocks.
- Bullets show as dots. Tasks show as checkboxes. This includes numbered tasks such as `1. [ ]`. Quotes show as a bar with lighter text.
- Wrapped text in a list item aligns after the marker.
- Completed tasks show in a lighter color with a line through them.
- Inline Markdown (`**`, `*`, `~~`, `` ` `` and link URLs) is hidden. It shows when the caret is in it.
- `~~strikethrough~~` and `_emphasis_` have styles. Tables use a monospaced font. `---` shows as a horizontal line.
- Fenced code shows as a Document Design System code block. The fences and the language name are hidden. On the line with the caret, they show in a lighter color, and you can edit them.
- Return after an opening fence adds the closing fence and puts the caret in the block. It does not add a fence if the fence opens a block that is already below. If you type the closing fence, the caret moves over the added fence.
- Checkboxes do not show in fenced code.
- Standalone images from the notebook (PNG, JPEG and WebP) show as images. Source mode shows their Markdown.
- The editor does not request external URLs.
- The caret blinks for approximately 10 seconds after each edit or caret move. Then it stays on. A caret that blinks all the time makes the page draw again two times each second.

To see all actions and shortcuts:

- On the web, push **⌘K** or click **ショートカット**.
- On the Mac, push **⌘K** or click the **⌘** button. The File, Edit and Note menus also show the commands.

### Tasks

- **⌘Return** changes plain text, a bullet or a numbered item into a task (`- [ ] `). On a task, it toggles the checkbox. It changes each selected line.
- To make a task, type `[]`, `［］` or `「」` (Japanese IME) at the start of a line or a bullet.
- On the Mac, the checklist button does the same as ⌘Return.
- When you click a checkbox, the app saves the note immediately. The save includes all other unsaved changes.

> **CAUTION:** Keep each note as one CodeMirror document. Do not use one input field for each paragraph or line. An old version did this. It made large gaps, and selection, paste and shortcuts across paragraphs did not operate. Do not reset the list styles globally. Markdown bullets must stay visible.

### Keyboard shortcuts

| Keys                                   | Action                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| ⌘P, ↑↓, Return, Esc                    | Search the titles, select a note, open it, close the list                                                   |
| ⌘F, ⌘G / ⌘⇧G                           | Find text in the note. Go to the next / previous match.                                                     |
| ⌘⌥[ / ⌘⌥]                              | Go to the previous / next Markdown heading. Headings in fenced code are not included.                       |
| Return                                 | Continue a list, a quote or a task, and number the items again. On an empty item, outdent or stop the list. |
| Return after ` ``` `                   | Add the closing fence if the block has none. Put the caret in the block.                                    |
| Return in heading text                 | Add an empty line above the heading. Do not split `##` from its text.                                       |
| Tab / ⇧Tab                             | Indent / outdent the list item. Nested numbers start at 1. In code, Return keeps the indent.                |
| ⌘Return                                | Make the line (or each selected line) a task, or toggle its checkbox                                        |
| `[]` at the start of a line            | Make a task (`- [ ] `). The editor ignores a space that you type immediately after it.                      |
| ⌘← / ←                                 | Stop after a bullet or checkbox first. Hidden markers do not need more key presses.                         |
| ⌘B / ⌘I / ⌘⇧X / ⌘⇧`                    | Toggle bold, italic, strikethrough or inline code on the selection                                          |
| `*` `_` `` ` `` `~` `[` on a selection | Put the marker around the selection. `~` adds `~~`. `[` makes a link and puts the caret in its URL.         |
| Paste a URL on selected text           | Make a link `[text](url)`                                                                                   |
| ⌥↑ / ⌥↓                                | Move the current or selected lines up / down. Numbered lists get new numbers.                               |
| ⌘-click a link                         | Open the link in the browser. Only valid `http` and `https` links open.                                     |
| ⇧Return                                | Add a line break in the current list item or quote                                                          |
| Delete at the end of a line            | Join the text of the next item. Its bullet, checkbox or number is removed.                                  |
| ⌘Backspace                             | Delete back to the bullet or checkbox, but not the marker                                                   |
| ⌫ after `## `                          | Remove the heading marker                                                                                   |
| ⌫ after a styled marker                | Remove all of the bullet, checkbox or heading marker in one step                                            |
| ⌘Z after `[]` / `「」`                 | Change the task back to the brackets that you typed                                                         |
| ⌘L                                     | Add a Markdown link and select its URL                                                                      |
| ⌘E                                     | Inline code                                                                                                 |
| ⌘K                                     | Show the actions and shortcuts. Use ↑↓ and Return to run one.                                               |
| ⌘S                                     | Save now. Usually, autosave makes this unnecessary.                                                         |
| ⌘+ (or ⌘=), ⌘−, ⌘0                     | Zoom in, zoom out or reset the note zoom. The app keeps the zoom for the next start.                        |
| ⌥⌘0 (Mac app)                          | Make the window the standard small size again                                                               |

## Web app

- The page is one editor. It has a narrow top bar and the note in the center, at a width that is easy to read.
- The top bar contains the note title, **新規ノート** (new note), **画像を添付** (attach image) and **ショートカット** (shortcuts). Click the note title to open the ⌘P note switcher.
- Errors show in a toast. You can close the toast. Save and load operations show no status text.
- The note switcher shows the notes that you opened recently first. The app keeps this list in `localStorage`. Use ↑↓, Return and Esc in the list.
- The app also keeps the last complete title list (IDs and titles only, no note text) in `localStorage`. The switcher shows it at once while the app gets the current list.
- The app reads the note that is highlighted in the switcher before you open it. It uses that copy only for 10 seconds.
- The note switcher searches the titles. To search the titles and the note text, select **本文も検索**.
- If the URL has no `?doc=` parameter, the app opens the most recent note.
- To install the mobile app, use the install menu of the browser. On iOS, use **Add to Home Screen**.
- The app has no offline cache and no offline sync.

## Mac app

### Install the Mac app

1. Install Xcode.
2. Build the app:

   ```sh
   pnpm build:macos
   ```

3. Copy `apps/macos/dist/Descartes.app` to `~/Applications`.
4. Open the app.

> **NOTE:** The build has an ad-hoc signature for local use. It is not notarized, so do not distribute it. The app requires macOS 14 or later.

### Use the Mac app

- Type in the window. Start the first line with `# Title`.
- **⌘P** finds a note. **⌘N** starts a new note. **⌘S** saves now.
- The window opens at a small size (520 × 600 points) the first time. Then the app keeps the last note and the window frame for the next start.
- To make the window small again, push **⌥⌘0** (**View** > **ウィンドウを標準の大きさに戻す**).
- The app saves the note before you open a different note, quit the app or go to a different app. It asks before it discards changes only if it cannot save them.
- If a save has a conflict, the app keeps your draft and stops autosave. Copy the draft. Then open the latest version again.
- The note picker searches only the titles.
- The appearance control at the top right changes the background transparency. The text does not fade. The macOS setting **Reduce Transparency** removes the glass effect.

The app serves the editor page from its own `descartes-editor://` scheme. A strict Content Security Policy blocks all network access from the page. Swift loads the note images with the Access credentials. It loads only the asset names that the attachment endpoint makes.

### Test the Mac app without credentials

1. Start the demo Worker:

   ```sh
   pnpm dev:demo --port 8788
   ```

2. Open the app in demo mode:

   ```sh
   open -n apps/macos/dist/Descartes.app --args --demo
   ```

3. To run the integration tests, keep the demo Worker running and run:

   ```sh
   DESCARTES_TEST_DEMO=1 pnpm test:macos
   ```

The integration tests use the embedded editor with the in-memory repository. They test create, read, update, conflicts and uploaded images. Demo mode does not send credentials.

## Autosave

The two clients save automatically. You do not have to push ⌘S.

Each save makes one Git commit. Each save uses one Worker request, two GitHub API calls and one D1 write. GitHub limits the requests that make content to approximately 80 each minute and 500 each hour. Thus, the clients do not save after each keystroke. They collect the changes and save them together.

The clients use these rules:

- A save starts 4 seconds after the last keystroke.
- If you type without a stop, a save starts not more than 45 seconds after the first unsaved change. Thus, continuous writing makes only some dozen commits each hour.
- A save starts immediately when you open a different note or when the window loses focus.
- On the web, a save also starts immediately when the tab becomes hidden or closes. This save uses a `keepalive` request. The page shows the warning for unsaved changes until the server accepts the save.
- The Mac app saves before it quits.
- Only one save operates at a time. The next save sends the changes that you made during a save. It uses the SHA from the previous save.
- The editor stays editable during a save.
- The clients do not autosave a draft if its first line is not `# Title`.
- After a conflict (HTTP 409), autosave stops. Autosave starts again after an explicit save is successful, or when you open a different note.
- After a different error, the client tries again after 30 seconds.

To change the times, edit these values:

| Client  | Value                                                              |
| ------- | ------------------------------------------------------------------ |
| Web     | `autosaveTiming` in `apps/web/src/App.tsx`                         |
| Mac app | `Notebook.Timing` in `apps/macos/Sources/Descartes/Notebook.swift` |

## Data and limits

### Notes and images

- Each note is the file `docs/<uuid>.md`. The first line is the title (`# Title`). If you change the title, the ID and the URL do not change.
- Each save must include the SHA that the editor read. The server rejects a save with an old SHA. The editor keeps the draft.
- If a note did not change, a save makes no commit.
- You can attach PNG, JPEG and WebP images of 4 MiB or less. The upload goes to `assets/<uuid>.<ext>` immediately. The editor adds a relative Markdown reference to the image. The note keeps the reference after the next save.
- If you remove the reference, the image file stays in Git.

### Lists and search

- Titles that the Worker already knows (from memory or D1) need no GitHub request, so the list is usually one page. A page stops only when it would read more than 16 notes from GitHub with D1, or 32 notes without D1.
- A complete list has an ETag. The web client sends it again, and an unchanged list is an empty `304`.
- The web client shows each page when it arrives. It does not wait for the list to open a note. When the tab becomes visible again, it gets the list again at most every 30 seconds.
- Title search is local and immediate.
- **本文も検索** searches the titles and the note text. The search ignores case and uses Unicode normalization. All terms (separated by spaces) must match. Title matches come first. The search shows a maximum of 50 results with snippets.
- The Mac note picker searches only the titles.

### Caches and consistency

- A warm Worker uses a snapshot of the repository tree for 15 seconds. Then it validates the snapshot again with GitHub ETags. Thus, external Git changes can take up to 15 seconds to show in lists and search.
- When you open a note, the Worker always reads its current SHA.
- A local save makes the snapshot of the current adapter invalid immediately.
- These functions decrease GitHub traffic: title and content caches with SHA keys, one request for the same concurrent reads, and a maximum of six concurrent blob reads in each repository.
- Each cache is for one repository, one branch and one credential.
- With D1, the Worker gets and indexes only the Git blob SHAs that the index does not have. When the index has the current tree, a search returns the best 50 matches in one API page. This is also true on a cold Worker. The completeness check and the search use one D1 batch.
- When the tree changes, the Worker deletes indexed versions that are not in the tree, at most every 10 minutes.
- For read requests, the repository privacy check runs at the same time as the read. The response is sent only after the check passes. Writes wait for the check.
- Without D1, full-text search reads the notebook in pages of limited size.
- On the web, a save confirms only the text that it sent. It does not block typing. The next save uses the SHA that the server returned. Changes after the save stay unsaved until the next save.
- In one Worker isolate, the storage adapter writes to the branch one write at a time. Different isolates and external changes use GitHub SHA conflicts for protection.

## Tests

### Deployment gate

`pnpm run deploy` and `pnpm deploy:check` stop before they call Cloudflare if one of these checks fails: types, lint, unit tests, build, Storybook interactions or layout.

> **CAUTION:** `cf deploy` and `pnpm --filter @descartes/web exec cf deploy` do not run this gate. Do not use them for a normal release.

### Storybook

1. On a new machine, install the test browsers one time:

   ```sh
   pnpm --filter @descartes/web install:browser
   ```

2. Start Storybook:

   ```sh
   pnpm storybook
   ```

   If port 6006 is in use, add `--port 6007`.

Storybook does not use the Cloudflare plugin. It uses synthetic in-memory APIs. It never uses real credentials or real notes.

The stories test the editor, task actions, paste and undo of a full note, list continuation, search, list load and error states, and block geometry at mobile and desktop widths. For more information, see [Storybook setup and test details](apps/web/.storybook/README.md).

### Production test

`pnpm test:production` loads the built app with the real `public/_headers` CSP. It uses only local mocks for the API and the assets. The test makes sure that:

- The CodeMirror styles and line wrap apply.
- Edit, task check and save operate without CSP violations, at mobile and desktop widths.
- A real Japanese IME composition operates. The test uses the Chromium DevTools protocol. `「」` becomes a task, and the composed text shows one time.
- The widgets show correctly after the editor renders again.

The CSP lets the trusted style elements that CodeMirror adds at runtime. It blocks inline JavaScript and inline HTML `style` attributes. The app does not run HTML or CSS from Markdown.

### Editor behavior tests

Keystroke scenarios find editing bugs. Unit tests of the command functions alone do not find all of them.

- **Shared scenarios:** Each scenario in [`tests/fixtures/editing-scenarios.json`](tests/fixtures/editing-scenarios.json) has a start note, a caret, keys (`{return}`, `{tab}`, `{cmd-return}`, …) and the expected Markdown and caret. Storybook types the keys into the real editor (`EditingScenarios.stories.tsx`) in Chromium and in WebKit. WebKit is the engine of the WKWebView in the Mac app.
- **Mac bridge tests:** `EditorBridgeTests.swift` loads the built editor into a WKWebView. It makes sure that notes and the read-only, source, zoom and new-note states get to the page. It makes sure that typing and menu commands (task, undo, bold, move lines) get back to the notebook. It makes sure that images load only through the authenticated asset path.
- **Mac key routing:** `EditorBridgeTests.testShortcutsTypedInTheEditorRunOnce` sends ⌘B, ⌘Z and ⌘− through the window and the menu, as AppKit does. Page shortcuts run one time. Other keys go to the app menu.
- **Fuzz tests:** `tests/edit-fuzz.test.ts` runs each shared command on 1,500 generated notes with lists, quotes, code, Japanese text and emoji. It uses random carets and selections. The commands must not cause exceptions, and the positions must be valid. Only near lines can change. A format toggle done two times, or a line moved up and then down, must give the initial note.
- **Command unit tests:** `tests/edit.test.ts` tests `packages/shared/src/edit.ts` (Return, Backspace, ⌘Return, `[]`, fences, CRLF). These tests are fast and run in `pnpm test`.

> **NOTE:** For each editing bug that you repair, add a scenario to `tests/fixtures/editing-scenarios.json`.

### Regression tests

The regression tests count requests, concurrency limits and styled lines. They do not use wall-clock limits, because these limits give unstable results. The tests examine:

- Tree invalidation after saves and after external SHA changes
- Immutable index writes that complete in the opposite order
- Removal of deleted files from results
- Isolation of credentials
- Retries after a failed load
- Old asynchronous responses
- Edits that you make during a save

The SQL tests use real SQLite/FTS5 and the D1 implementation of workerd. The Mac picker tests measure the field editor between the native search and clear buttons. They also do this during a live resize and IME input.

```sh
pnpm test        # API, cache/concurrency, search, client, editing commands (with fuzz), jsdom save races
pnpm check       # TypeScript, format and lint
pnpm build       # Production Worker and web app
pnpm test:macos  # Editor page build, then Swift tests: WKWebView bridge, scheme/CSP, menus, autosave
# With pnpm dev:demo --port 8788 running:
DESCARTES_TEST_DEMO=1 pnpm test:macos  # Embedded editor: create/read/update, conflicts, uploaded images
```

## Architecture

### API

- `apps/api/src/routes.ts` contains the Hono routes, the write-origin checks, the validation and the JSON errors.
- `auth.ts` verifies the Access JWTs. The production repository resolver runs only after this verification.
- `repository.ts` is the storage contract. The demo and the GitHub adapter implement it.
- The API combines repository privacy checks that occur at the same time. It **does not keep the result between requests**.
- All API responses, also errors, are private and use `no-store`.

### Limits

- A GitHub scan reads a maximum of 16 notes for each request with D1, or 32 without D1. D1 needs the lower limit for large row writes. These limits keep authentication, privacy and tree reads in the [50-subrequest limit of Workers Free](https://developers.cloudflare.com/workers/platform/limits/#subrequests).
- These request limits do not make sure that very large notes stay in the CPU limit of the Free plan.
- A search with a full index uses the trigram FTS5 index of D1. It joins the results with the IDs and SHAs of the current Git tree and returns one page of limited size.
- Terms of one or two characters use an exact substring filter after normalization. Thus, short terms and Japanese terms do not lose matches.
- A search cursor counts examined notes, not matches. Thus, an empty result page can have a next cursor.
- The shared client reads all pages. It shows the best 50 matches after each page. You can cancel it between pages.

### Caches

- The GitHub adapter keeps a maximum of 8 MiB of UTF-16 text or 1,024 blobs, 4,096 titles and 16 search result sets for each repository.
- Production keeps a maximum of four adapters, one for each credential scope.
- These caches only make the app faster. They are not durable storage. If a cache removes data, or if an isolate is cold, the results must stay correct.

### Editor performance

The two clients use the incremental parser and viewport rendering of CodeMirror. The editor calculates decorations only for the visible ranges. It moves them with each edit, also during IME composition.

The editor uses only the GFM Markdown language of CodeMirror. It does not use `markdown()`, because that function also adds the HTML, CSS and JavaScript parsers and autocompletion. This made the editor JavaScript 25% smaller (755 KB to 566 KB, 250 KB to 182 KB with gzip). The editor does not highlight inline HTML in a note as HTML.

In the Mac app, with the window focused and no input, a caret that blinks all the time used approximately 5% CPU in total (the app and the WebKit processes). With the window not focused, the use was 0%. The caret now stops after approximately 10 seconds (`CARET_BLINKS` in `apps/web/src/NoteView.tsx`).

## Persistent search index

The production configuration declares the `SEARCH_DB` binding for the D1 database `descartes-search`. Without this binding, the app uses the paged search on GitHub.

### Make the search index

Apply the migration one time before you add the binding.

1. Go to `apps/web`.
2. Log in to Cloudflare:

   ```sh
   pnpm exec cf auth login
   ```

3. Show the D1 databases:

   ```sh
   pnpm exec cf d1 list
   ```

4. If `descartes-search` is not in the list, make it:

   ```sh
   pnpm exec cf d1 create --name descartes-search --read-replication-mode disabled
   ```

5. Apply the migration. Use the database UUID from step 3 or step 4. Do not use the database name or the binding name.

   ```sh
   pnpm exec cf d1 migrations apply <database-uuid> --dir ../api/migrations
   ```

6. Deploy. This runs the deployment gate and keeps the current secrets. For the first deployment, add `--secrets-file .dev.vars`.

   ```sh
   pnpm --dir ../.. run deploy
   ```

> **WARNING:** Make the D1 database only in the correct account and jurisdiction. The database contains the private text of your notes.

### Index data

- D1 contains the note text and an opaque digest of the repository, branch and credential scope. It **does not contain the credential**.
- Each index read requires Access authentication and a new repository privacy check.
- Blob rows do not change. Each query joins the current tree. Thus, an old read cannot replace newer text. The index does not return versions that were changed or deleted outside the app.
- List, search, read and save requests add missing SHAs automatically.
- The text limit for each D1 row and batch is 2 MiB. If the text is larger after normalization, or if D1 is not available or not migrated, the Worker uses GitHub. It tries D1 again after 30 seconds.
- If the index update fails after a successful GitHub commit, the save is still successful.
- The index does not need a background sync of the full repository or a webhook secret.

### Clean or rebuild the search index

The Worker deletes old SHA versions of the current credential scope automatically, not more than one time in 10 minutes. Old credential scopes stay in the index until you remove them. Clean the index to remove them. Also clean it after you change the normalization or the schema.

1. Delete all rows in the `search_blobs` table of the correct D1 database. A delete trigger also removes the FTS entries.
2. Open the note list or do a search. The Worker adds the current Git SHAs again.

> **WARNING:** Do not delete the GitHub repository to rebuild the index. The repository is the only source of your notes. The index is only a copy.

Use versioned migrations for schema changes.

## Measure the deployed app

### Request data

- Each API response, also an error response, has a `Server-Timing` header (auth, privacy, operation, total) and a random `X-Request-ID` header.
- Production writes an `api_request` log record. The record contains only the operation name, method, status, timings and request ID.
- The log record does not contain note IDs, titles, Markdown, search queries, tokens or exception messages.
- Cloudflare observability is on. It removes query strings. It does not write the automatic invocation URL logs.

To compare the timings of read, list, search and save requests, use the network tools of the client or the Cloudflare logs.

> **CAUTION:** Do not use public latency or benchmark endpoints. Do not write credentials to logs.

Measure the real production latency and throughput after you deploy. Use the real data and the real Access configuration.

### Verify a deployment

1. Build the app locally:

   ```sh
   pnpm build
   ```

2. Run the verification:

   ```sh
   pnpm verify:deploy
   ```

The script does these checks:

1. It compares the JavaScript and CSS assets in the deployed HTML, and their bytes, with the latest local production build.
2. It uses the Access configuration of the Mac app. It reads the note list, reads notes and searches. It examines the timing and `no-store` headers. It makes sure that the API rejects requests without authentication.

> **NOTE:** A healthy API does not prove that the new UI is deployed. Always compare the assets.

The script shows only the result, the asset counts and the timings. It does not show titles, note IDs, queries or credentials. It never makes, changes or deletes notes. Its reads can add rows to the D1 index.

## References

- [Hono](https://hono.dev/)
- [Document Design System](https://github.com/sorafujitani/document-design-system)
- [Vite+](https://viteplus.dev/guide/)
- [Cloudflare CLI](https://developers.cloudflare.com/cf/projects/)
- [Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
