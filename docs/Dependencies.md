# Dependencies and local runtime

Verified November 28, 2026. Direct dependencies use exact versions in
`package.json`; `pnpm-lock.yaml` pins the transitive tree.

| Component                                                                                                                                                                               | Pin                                            | Primary evidence                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Effect, server lifecycle                                                                                                                                                                | 4.1.4                                          | [Registry](https://registry.npmjs.org/effect/4.1.4)                                                                                                             |
| React and React DOM                                                                                                                                                                     | 19.3.1                                         | [React versions](https://react.dev/versions), [registry](https://registry.npmjs.org/react/19.3.1)                                                               |
| TypeScript, retained comparison and rollback compiler                                                                                                                                   | 7.0.2                                          | [Microsoft release announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/), [registry](https://registry.npmjs.org/typescript/7.0.2) |
| Oxc tsrs, command-line type checking                                                                                                                                                    | 0.25.0-ts7.1.0-beta                            | [Primary documentation](https://github.com/oxc-project/tsrs), [registry](https://registry.npmjs.org/tsrs/0.25.0-ts7.1.0-beta)                                   |
| Vite                                                                                                                                                                                    | 8.3.8                                          | [Vite 8 requirements](https://v8.vite.dev/guide/), [registry](https://registry.npmjs.org/vite/8.3.8)                                                            |
| React Vite plugin                                                                                                                                                                       | 6.3.0                                          | [Registry](https://registry.npmjs.org/@vitejs/plugin-react/6.3.0)                                                                                               |
| Fastify                                                                                                                                                                                 | 5.12.8                                         | [Fastify v5 requirements](https://fastify.dev/docs/latest/Guides/Migration-Guide-V5/), [registry](https://registry.npmjs.org/fastify/5.12.8)                    |
| Google auth library                                                                                                                                                                     | 11.3.4                                         | [Registry and Node requirement](https://registry.npmjs.org/google-auth-library/11.3.4)                                                                          |
| Web Push                                                                                                                                                                                | 4.0.0                                          | [Registry](https://registry.npmjs.org/web-push/4.0.0)                                                                                                           |
| Vitest                                                                                                                                                                                  | 5.1.0                                          | [Registry and Node requirements](https://registry.npmjs.org/vitest/5.1.0)                                                                                       |
| oxlint, TypeScript and JavaScript lint                                                                                                                                                  | 1.94.0                                         | [Official documentation](https://oxc.rs/docs/guide/usage/linter.html), [registry](https://registry.npmjs.org/oxlint/1.94.0)                                     |
| oxfmt, TypeScript and JavaScript formatter                                                                                                                                              | 0.77.0                                         | [Official documentation](https://oxc.rs/docs/guide/usage/formatter.html), [registry](https://registry.npmjs.org/oxfmt/0.77.0)                                   |
| Playwright test runner, development real-browser smoke suite (Chromium and WebKit)                                                                                                      | 1.65.0                                         | [Official documentation](https://playwright.dev/docs/intro), [registry](https://registry.npmjs.org/@playwright/test/1.65.0)                                     |
| React Markdown                                                                                                                                                                          | 10.1.0                                         | [Official documentation](https://github.com/remarkjs/react-markdown), [registry](https://registry.npmjs.org/react-markdown/10.1.0)                              |
| remark-gfm                                                                                                                                                                              | 4.0.1                                          | [Official documentation](https://github.com/remarkjs/remark-gfm), [registry](https://registry.npmjs.org/remark-gfm/4.0.1)                                       |
| mdast-util-from-markdown, micromark-extension-gfm and mdast-util-gfm, plain text for previews, Today, notifications, search snippets and saved titles (server, and a lazy client chunk) | 2.1.0 / 3.0.0 / 3.1.0                          | [Official documentation](https://github.com/syntax-tree/mdast-util-from-markdown), [registry](https://registry.npmjs.org/mdast-util-from-markdown/2.1.0)        |
| yaml, development parser that `tests/workflows.test.ts` reads the GitHub workflows with                                                                                                 | 2.9.1                                          | [Official documentation](https://eemeli.org/yaml/), [registry](https://registry.npmjs.org/yaml/2.9.1)                                                           |
| jsdom, development DOM tests                                                                                                                                                            | 31.0.0                                         | [Official documentation](https://github.com/jsdom/jsdom), [registry](https://registry.npmjs.org/jsdom/31.0.0)                                                   |
| Base UI, web context menus and popovers                                                                                                                                                 | 1.9.0                                          | [Official documentation](https://base-ui.com/react/overview/about), [registry](https://registry.npmjs.org/@base-ui/react/1.9.0)                                 |
| Tailwind CSS and Vite plugin                                                                                                                                                            | 4.3.5                                          | [Theme variables](https://tailwindcss.com/docs/theme), [registry](https://registry.npmjs.org/tailwindcss/4.3.5)                                                 |
| clsx and tailwind-merge, shared control classes                                                                                                                                         | 2.1.1 / 3.7.0                                  | [clsx](https://github.com/lukeed/clsx), [tailwind-merge](https://github.com/dcastil/tailwind-merge)                                                             |
| highlight.js, reply code colors (lazy chunk, common grammars only)                                                                                                                      | 11.12.0                                        | [Official documentation](https://highlightjs.readthedocs.io/), [registry](https://registry.npmjs.org/highlight.js/11.12.0)                                      |
| SQLite                                                                                                                                                                                  | 3.53.4 in Node 24.22.2; 3.54.0 in Node 26.13.0 | [Node SQLite API](https://nodejs.org/api/sqlite.html) and `SELECT sqlite_version()`                                                                             |

Effect is confined to server code. Worker jobs run in fibers; shutdown interrupts pending
background work and drains delivery before closing its dependencies. Public runtime methods
remain Promise-based. SQLite owns notification retry state, and uncertain submissions are
never replayed automatically.

Effect 4.1.4 is the current pinned release. The app does not add platform or test adapter packages.

`.node-version` selects Node 24.22.2. The engine range also permits Node 26.13
and later releases within major 26. Both versions satisfy the published
requirements of Vite, Fastify, Google auth, and Vitest. Odd Node majors are excluded.
No third-party SQLite driver or native build is required. Node ships the database
binding and engine (and production runs on the Bun in `.bun-version` via `pnpm run build:server:bun`).

`components.json` configures shadcn's Base UI registry conventions; the customized
components live in this repository. The shadcn CLI is development tooling rather than a
runtime dependency.

The app contract tests passed under Node 24.22.2 and Node 26.13.0. Integration and
browser evidence records its actual runtime in the validation ledger (`docs/ledger/`). This does
not claim that every accepted future patch release has been tested.

## Command-line type checking

`pnpm run typecheck` and the first step of `pnpm run build` use the exactly pinned
Oxc tsrs with `--noEmit` and the existing `tsconfig.json`. Its strictness, included
files and other compiler options are unchanged. Vite, the service-worker build,
the server's `tsx` dev runtime and the Bun server bundle keep producing and running JavaScript.

This is a prerelease targeting TypeScript 7.1 development semantics. Retain
TypeScript 7.0.2 for comparisons and rollback with `pnpm exec tsc --noEmit`.
The repository uses the compiler CLI and does not depend on a compiler API.
The [compatibility record](https://github.com/oxc-project/tsrs/blob/main/docs/COMPATIBILITY.md)
lists known gaps and supported platforms. The lockfile retains every published
optional native package: macOS arm64 and Linux x64/arm64 with GNU and musl libc.
Do not omit optional dependencies when installing the checker.

## Type-aware linting and formatting

`.oxlintrc.json` sets `options.typeAware`, so `pnpm run lint` also runs the
`typescript/*` rules that need type information. Oxlint 1.92 and later find the
`tsrs-lint` launcher that the pinned tsrs package installs in `node_modules/.bin`
and prefer it over `tsgolint`. Do not install `oxlint-tsgolint`: without
`tsrs-lint` the run fails with "Failed to find type-aware linter executable"
instead of quietly switching engines. `pnpm run typecheck` stays on `tsrs --noEmit`
because `oxlint --type-check` also checks `.agents/tools` files that `tsconfig.json`
does not include.

`oxfmt` formats TypeScript and JavaScript files (`pnpm run format` / `pnpm run format:check`).

# App state and authentication

The app SQLite database is the canonical store for WildBots: identities, browser and native
sessions, assistants and their harness configurations, transcripts, message queues, persistent
memory, skills, routines, group rooms, encrypted logins (`bot_secrets`), preferences, drafts,
read positions, submission intents, actor attribution, task participants, explicit routine
recipients, subscriptions, notification discovery records, delivery attempts, and the discovery
cursor. An uncertain submission stays durable and reconciles before any manual retry; the app
never resends it automatically.

Notification discoveries remain available for 30 days so an event arriving before
its admission receipt can later acquire the correct recipients. Outbox uniqueness
prevents duplicate enqueueing for the same event and person. Delivery to each device
has its own success record. Push has at-least-once transport semantics; a crash after
a push provider accepts delivery can repeat that delivery. The notification tag
lets the service worker replace the same event's notification.

Google ID tokens must have a verified email matching `HOUSEHOLD_EMAILS`. Every
session request checks the current allowlist. Cookies are HTTP-only, same-site
strict, and secure in production. Browser API writes require the configured origin and the
session's CSRF token. Production startup fails without HTTPS, Google configuration,
and an explicit household allowlist. A public listener or public origin enforces
the same rules even if `NODE_ENV=development`; forgetting that environment flag
cannot expose a development sign-in route. HTTPS origins always set secure cookies.

The native iOS app uses the same allowlist through a PKCE-bound browser handoff.
Opaque bearer sessions are hashed in SQLite and expire after seven days. Native
requests omit Origin and cookies; any bearer request with Origin is rejected.
Session revocation also removes its APNs device registrations. The native
[authentication contract](native-api.md) records the endpoints and expiry rules.
APNs uses Node's built-in cryptography and HTTP/2; no additional npm dependency
is required.

For local browser validation, `LOCAL_DEV_AUTH=true` permits two local identities
only in development, with both the listener and configured origin on loopback.
The route also checks the client's direct IP. It cannot be enabled in production.

For Vite development, run the server with
`APP_ORIGIN=http://127.0.0.1:5173 LOCAL_DEV_AUTH=true pnpm run dev`, then run
`pnpm run dev:client` in another terminal. Vite proxies `/api` to the local server,
so browser requests stay on one origin. For the built application, use the default
origin `http://127.0.0.1:3000` with `LOCAL_DEV_AUTH=true pnpm start`.
