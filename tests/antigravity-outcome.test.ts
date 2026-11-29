import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateAntigravityTurnOutcome,
  getAntigravityQuotaHit,
  parseAntigravityResetAt,
  recordAntigravityQuotaHit,
  resetAntigravityQuotaHit,
  watchAntigravityPromptOutcome,
} from "../src/server/harness/antigravity-outcome.js";
import { extractAntigravityInlineError } from "../src/server/harness/antigravity-driver.js";

const dirs: string[] = [];
afterEach(() => {
  resetAntigravityQuotaHit();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("antigravity turn outcome & quirks", () => {
  it("maps refusal stopReason to Antigravity quota exhaustion message", () => {
    const now = Date.parse("2026-11-29T12:00:00.000Z");
    const outcome = evaluateAntigravityTurnOutcome("refusal", undefined, now);
    expect(outcome).toMatchObject({
      kind: "usage_limit",
      code: "QUOTA_EXHAUSTED",
      brokenSession: false,
      recoverable: true,
    });
    expect(outcome?.message).toContain("You have reached your Antigravity quota for this period.");
  });

  it("reads QUOTA_EXHAUSTED and reset duration from native trajectory SQLite steps", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "wb-agy-outcome-"));
    dirs.push(profileDir);
    const convDir = join(profileDir, "antigravity-acp", "conversations");
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, "sess_123.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
      0,
      15,
      Buffer.from("prior reply"),
    );

    const check = await watchAntigravityPromptOutcome(profileDir, "sess_123");
    const payload = Buffer.from(
      "Error 429, Message: Quota exhausted. Resets in 4m30s., Status: RESOURCE_EXHAUSTED [reason:QUOTA_EXHAUSTED quotaResetDelay:4m30s]",
    );
    db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
      1,
      17,
      payload,
    );
    db.close();

    const now = Date.parse("2026-11-29T12:00:00.000Z");
    const outcome = await check("end_turn", now);
    expect(outcome).toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-11-29T12:04:30.000Z",
      brokenSession: false,
    });
    expect(outcome?.message).toContain("You have reached your Antigravity quota for this period.");
    expect(outcome?.message).toContain("Resets in 5m.");
  });

  it("marks INVALID_THINKING_SIGNATURE as a broken non-recoverable session", () => {
    const payload = Buffer.from(
      "Error 400, Message: messages.2.content.0.thinking.signature: Field required, Status: INVALID_ARGUMENT",
    );
    const outcome = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload,
      reachedModel: false,
    });
    expect(outcome).toMatchObject({
      kind: "provider_error",
      code: "INVALID_THINKING_SIGNATURE",
      brokenSession: true,
      recoverable: false,
    });
  });

  it("extracts Google account verification URL from 403 VALIDATION_REQUIRED payload", () => {
    const json = JSON.stringify({
      error: {
        code: 403,
        status: "PERMISSION_DENIED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            domain: "cloudcode-pa.googleapis.com",
            reason: "VALIDATION_REQUIRED",
            metadata: { validation_url: "https://accounts.google.com/verify/example" },
          },
        ],
      },
    });
    const outcome = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: Buffer.from(`Upstream error: ${json}`),
      reachedModel: false,
    });
    expect(outcome).toMatchObject({
      kind: "permission_error",
      code: "VALIDATION_REQUIRED",
      verificationUrl: "https://accounts.google.com/verify/example",
    });
    expect(outcome?.message).toContain("https://accounts.google.com/verify/example");
  });

  it("parses Go reset durations and quota reset timestamps and tracks active quota hits", () => {
    const now = Date.parse("2026-11-29T12:00:00.000Z");
    expect(parseAntigravityResetAt("quotaResetTimeStamp:2026-11-29T13:15:00Z", now)).toBe(
      "2026-11-29T13:15:00.000Z",
    );
    expect(parseAntigravityResetAt("Resets in 1h30m.", now)).toBe("2026-11-29T13:30:00.000Z");

    recordAntigravityQuotaHit(
      "/tmp/agy",
      { resetAt: "2026-11-29T13:30:00.000Z", message: "hit" },
      now,
    );
    expect(getAntigravityQuotaHit("/tmp/agy", now + 60_000)?.resetAt).toBe(
      "2026-11-29T13:30:00.000Z",
    );
    expect(
      getAntigravityQuotaHit("/tmp/agy", Date.parse("2026-11-29T13:31:00.000Z")),
    ).toBeUndefined();

    expect(
      extractAntigravityInlineError(
        "⚠️ You have reached your Antigravity quota for this period. Resets in 10m.",
      ),
    ).toContain("reached your Antigravity quota");
  });
});
