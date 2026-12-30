import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pinnedBun } from "../helpers/pinned-bun";

const SCRIPT = fileURLToPath(new URL("../../.agents/tools/read-performance.mjs", import.meta.url));

describe("read-performance.mjs", () => {
  it(
    "runs end-to-end on the pinned Bun with chronological seeding that keeps chat0 inside the search window",
    { timeout: 30_000 },
    async ({ skip }) => {
      const bun = await pinnedBun(skip);
      // 11 other chats * 1,000 rows = 1,100 needle matches (> MATCH_WINDOW of 1,000), so
      // reverting the seed loop to write chat0 first and other chats after breaks the search assertion.
      const output = execFileSync(
        bun,
        [
          "run",
          "--no-env-file",
          "--no-install",
          SCRIPT,
          "--chats=12",
          "--primary-rows=200",
          "--other-rows=1000",
          "--events=100",
          "--routines=2",
          "--routine-runs=10",
          "--redact-chunks=10",
          "--samples=2",
          "--plans",
        ],
        { encoding: "utf8", timeout: 25_000 },
      );
      expect(output).toContain("Search across 12 assistants");
      expect(output).toContain("ms cpu");
      expect(output).toContain("ms wall");
      expect(output).toContain("appendMessages, 600-char reply");
      expect(output).toContain("events.recordEvents, one event");
      expect(output).toContain("events.enqueueKnownEvents");
      expect(output).toContain("notifications.readOnDevices");
      expect(output).toContain("retention.pruneRetention, first pass");
      expect(output).toContain("forgetBot");
      expect(output).toContain("startup: new Store(), pass 1");
    },
  );
});
