# Validation ledger entries

Each validation record is one file here, named `<UTC stamp>-<slug>.md`, for example
`20261021T190417Z-app-release-f257cc09.md`. The stamp is `YYYYMMDDTHHMMSSZ`, so a
directory listing sorts oldest to newest, and two entries never share a name.
Entries through October 21, 2026 stay in the frozen archive,
[`docs/ValidationLedger.md`](../ValidationLedger.md); do not add to it.

Production releases deploy via [`scripts/deploy.ts`](../../scripts/deploy.ts) (`pnpm run deploy`).
Record release, qualification, or feature validation runs here using the shape below.

## Entry format

- A heading `# <Month day> <what was validated>`, such as `# October 21 app release f257cc0`.
- Prose that names the exact code state: the commit or the `node .agents/tools/source-state.mjs`
  fingerprint (add path prefixes for one component), and the runtime versions that matter.
- The checks that ran and their results, kept apart: application tests, browser/e2e runs,
  visual checks, and acceptance that needs a physical phone or an external service. Say what
  was not exercised.
- Links to retained evidence in `docs/evidence/`, written relative to this directory
  (`../evidence/<file>`). Link earlier entries as `../ValidationLedger.md`.

`source-state.mjs` leaves this directory out of the fingerprint, as it does the archive,
because entries record fingerprints rather than change them.
