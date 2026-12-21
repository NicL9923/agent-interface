/**
 * Default app and control ports for standalone `e2e/server.ts` runs (where the control port reports CSP violations).
 * Playwright workers call `startE2eServer()` with ephemeral loopback ports, so they do not read `E2E_PORT`.
 * Set `E2E_PORT` to move both standalone ports; otherwise they default to 4173 and 4174.
 */
const raw = process.env.E2E_PORT;
export const port = raw ? Number(raw) : 4173;
// A typo must not quietly fall back to 4173, where another worktree's suite may be listening.
if (!Number.isInteger(port) || port < 1024 || port > 65534) {
  throw new Error(
    `E2E_PORT must be a whole number from 1024 to 65534 (the control port is the next one), got ${JSON.stringify(raw)}.`,
  );
}
export const controlPort = port + 1;
