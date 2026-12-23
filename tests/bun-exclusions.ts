/**
 * Server tests that do not pass under Bun yet, each with why. `pnpm run test:bun` skips exactly
 * these; everything else in `tests/` without a jsdom environment runs under the pinned Bun.
 * tests/bun-exclusions.test.ts fails when an entry no longer names a real test.
 */
const SOCKET_TURNS =
  "Intermittent under Bun: real socket I/O gets a fixed number of event loop turns per step of fake time.";

export const BUN_EXCLUSIONS: ReadonlyArray<{ file: string; test: string; reason: string }> = [
  {
    file: "tests/apns.test.ts",
    test: "rotates cleanly to a fresh HTTP/2 session after GOAWAY without cascading errors",
    reason: "The in-process HTTP/2 test server behaves differently under Bun than Apple's does.",
  },
  {
    file: "tests/apns.test.ts",
    test: "fails promptly when a stream is aborted with RST_STREAM instead of waiting for request timeout",
    reason: "Bun reports an aborted stream as a status 0 response, from the same test server.",
  },
  {
    file: "tests/apns.test.ts",
    test: "destroys an idle HTTP/2 session after idleTimeoutMs and reconnects for the next push",
    reason: "The same test server never sees Bun's second session.",
  },
  {
    file: "tests/conversation-events.test.ts",
    test: "destroys a real ServerResponse over a stalled socket on backpressure eviction and frees its slot",
    reason: "Relies on Node's socket buffering to stall a response.",
  },
  {
    file: "tests/conversation-events.test.ts",
    test: "sends a notice when the runtime reports a change, one per burst of streamed frames",
    reason: "Intermittent under Bun.",
  },
  {
    file: "tests/group-catalog-watch.test.ts",
    test: "tells each person when a room they can open changes outside the app, never about one they cannot",
    reason: SOCKET_TURNS,
  },
  {
    file: "tests/group-catalog-watch.test.ts",
    test: "tells everyone who can open the room as soon as a message is sent through the app",
    reason: SOCKET_TURNS,
  },
  {
    file: "tests/group-catalog-watch.test.ts",
    test: "tells a device that connects while another is open at once, with no extra runtime read",
    reason: SOCKET_TURNS,
  },
  {
    file: "tests/group-watch.test.ts",
    test: "wakes group watchers immediately on POST /api/groups/:roomId/messages without waiting for the 2s poll",
    reason:
      "Allows 50 ms of fake time for real socket I/O, which Bun sometimes exceeds under load.",
  },
  {
    file: "tests/harness-antigravity-driver.test.ts",
    test: "keeps all advertised models when one model switch times out during listModels",
    reason: "Its 250 ms request timeout is too tight for a loaded Bun child process.",
  },
  {
    file: "tests/uploads.test.ts",
    test: "sends Markdown and CSV as plain text and refuses formats it can't read",
    reason: "Bun's File adds ;charset=utf-8 to text types. This code only runs in the browser.",
  },
];
