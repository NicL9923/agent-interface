# Dependencies and local runtime

Direct dependencies use exact versions in [package.json](../package.json) and transitive packages
are locked in `pnpm-lock.yaml`. Node and Bun pins live in [`.node-version`](../.node-version) and
[`.bun-version`](../.bun-version).

## Runtime and stack choices

- **Node and Bun:** `.node-version` pins the tested Node 26 LTS release; `package.json` requires
  Node 26.15.1+ (`^26.15.1`). Production runs as a bundled Bun server
  (`pnpm run build:server:bun`) on the exact Bun version in `.bun-version`.
- **Database:** SQLite runs through Node's and Bun's built-in SQLite bindings, with no
  third-party native SQLite driver.
- **Server and concurrency:** Fastify serves the API and static client. Effect is confined to
  server code: worker jobs run in fibers, shutdown interrupts pending background work and drains
  delivery before closing dependencies, and public runtime methods stay Promise-based. SQLite
  owns notification retry state, and uncertain submissions are never replayed automatically. No
  Effect platform or test adapter packages are used.
- **Web client:** React and Vite power the UI, with unprefixed Tailwind CSS 4 utilities via
  `src/ui.css`, Base UI for menus/popovers, `clsx`/`tailwind-merge`, and lazy-loaded
  `highlight.js` (common grammars only). Chat Markdown uses the in-repo CommonMark + GFM parser
  (`src/components/markdown-parser.ts`) rendered as escaped static HTML islands; `katex` (MathML
  output) and `pele` (Mermaid to SVG) load only when a reply holds math or a diagram. `components.json` records
  shadcn Base UI conventions; customized components live in `src/components/ui`, and the shadcn CLI
  is not a runtime dependency.
- **Auth and push:** `google-auth-library` verifies Google ID tokens, `web-push` sends Web Push,
  and APNs uses built-in cryptography and HTTP/2 with no extra npm dependency.
- **Testing:** Vitest (with `jsdom` for UI tests) and Playwright (Chromium and WebKit).

A weekly audit fails on high or critical advisories and lists every advisory in one issue.

## Command-line type checking

`pnpm run typecheck` and `pnpm run build` run the pinned Oxc `tsrs --noEmit` against
`tsconfig.json`. Keep `typescript` (pinned in [package.json](../package.json)) installed for
comparison and rollback via `pnpm exec tsc --noEmit`. The repository uses the compiler CLI only,
not a compiler API. See the
[tsrs compatibility record](https://github.com/oxc-project/tsrs/blob/main/docs/COMPATIBILITY.md).

`pnpm-lock.yaml` must keep every optional `tsrs` native binary package (macOS arm64 and Linux
x64/arm64 GNU and musl). Do not omit optional dependencies when installing or updating the
lockfile.

## Type-aware linting and formatting

`.oxlintrc.json` sets `options.typeAware`, so `pnpm run lint` runs type-aware `typescript/*`
rules through the `tsrs-lint` binary installed by `tsrs` in `node_modules/.bin`. Do not install
`oxlint-tsgolint`: missing `tsrs-lint` must fail loudly instead of switching engines.
`pnpm run typecheck` stays on `tsrs --noEmit` because `oxlint --type-check` also checks
`.agents/tools` files outside `tsconfig.json`.

`oxfmt` formats TypeScript, JavaScript, CSS, JSON, Markdown, and YAML files
(`pnpm run format` / `pnpm run format:check`).

## App state and authentication

The app SQLite database is the canonical store for WildBots: identities, browser and native
sessions, assistants and harness configs, transcripts, message queues, memory, skills, routines,
group rooms, encrypted logins (`bot_secrets`), preferences, drafts, read positions, submission
intents, actor attribution, task participants, routine recipients, notification subscriptions,
discovery records, delivery attempts, and the discovery cursor. Uncertain submissions stay
durable and reconcile before any manual retry; the app never resends them automatically.

Notification discoveries stay available for 30 days so events arriving before an admission
receipt still match recipients. Outbox uniqueness prevents duplicate enqueueing per event and
person, and each device tracks its own delivery success. Push is at-least-once; notification tags
let the service worker replace duplicate alerts.

Google ID tokens require a verified email in `HOUSEHOLD_EMAILS`, and every session request
rechecks the current allowlist. Session cookies are HttpOnly, `SameSite=Strict`, and `Secure` on
HTTPS origins. Browser API writes require the configured `Origin` and the session CSRF token.
Production startup fails without HTTPS, Google sign-in configuration, and an explicit allowlist.
A public listener or public origin enforces production rules even if `NODE_ENV=development`.

The native iOS client uses the same allowlist via a PKCE-bound browser handoff. Opaque bearer
sessions are hashed in SQLite and expire after seven days; bearer requests omit cookies and
`Origin` (any bearer request with `Origin` is rejected), and session revocation removes its APNs
device registrations. See [native-api.md](native-api.md).

`LOCAL_DEV_AUTH=true` enables two local identities only in development when both the listener and
`APP_ORIGIN` are loopback and the client's direct IP is loopback. See [README.md](../README.md)
for local dev and validation commands.
