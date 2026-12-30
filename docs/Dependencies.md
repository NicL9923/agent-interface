# Dependencies and local runtime

Direct dependencies are exact in [package.json](../package.json). Node and Bun pins live in [`.node-version`](../.node-version) and
[`.bun-version`](../.bun-version).

## Runtime and stack choices

- **Node and Bun:** Node runs tooling and tests. Production is a bundled Bun server.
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

A weekly audit checks both production and build/dev dependencies, labels each advisory by scope in
one issue, fails only on high or critical production advisories, and compares runtime, browser image,
and workflow action pins with upstream.

## Command-line type checking

`pnpm run typecheck` and `pnpm run build` run the pinned Oxc `tsrs --noEmit` against
`tsconfig.json`. Keep `typescript` (pinned in [package.json](../package.json)) installed for
comparison and rollback via `pnpm exec tsc --noEmit`. The repository uses the compiler CLI only,
not a compiler API. See the
[tsrs compatibility record](https://github.com/oxc-project/tsrs/blob/main/docs/COMPATIBILITY.md).

`tests/tooling/repo-pins.test.ts` fails if the lockfile loses an optional `tsrs` binary. Never omit optional
dependencies when updating it.

## Type-aware linting and formatting

`.oxlintrc.json` sets `options.typeAware`, so `pnpm run lint` runs type-aware `typescript/*`
rules through the `tsrs-lint` binary installed by `tsrs` in `node_modules/.bin`. Do not install
`oxlint-tsgolint`: missing `tsrs-lint` must fail loudly instead of switching engines.
`pnpm run typecheck` stays on `tsrs --noEmit` because `oxlint --type-check` also checks
`.agents/tools` files outside `tsconfig.json`.

`oxfmt` formats TypeScript, JavaScript, CSS, JSON, Markdown, and YAML files
(`pnpm run format` / `pnpm run format:check`).

## App state

The app's SQLite database is the canonical store. Uncertain submissions stay durable and are
reconciled before any manual retry; the app never resends them automatically.

Notification discoveries stay for 30 days, so events that arrive before an admission receipt still
match recipients. The outbox queues each event once per person, and each device tracks its own
delivery. Push is at-least-once; notification tags let the service worker replace duplicate alerts.

Sign-in rules are in [native-api.md](native-api.md#sign-in-contract-version-1) and
[Hosting](Hosting.md#google-setup). `LOCAL_DEV_AUTH=true` enables two local identities only in
development, when the listener, `APP_ORIGIN` and the client's direct IP are all loopback.
