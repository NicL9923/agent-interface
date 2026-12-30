import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  antigravityPlannerStepHasToolCalls,
  evaluateAntigravityTurnOutcome,
  getAntigravityQuotaHit,
  parseAntigravityResetAt,
  recordAntigravityQuotaHit,
  resetAntigravityQuotaHit,
  watchAntigravityPromptOutcome,
} from "../../src/server/harness/antigravity-outcome.js";
import { extractAntigravityInlineError } from "../../src/server/harness/antigravity-driver.js";
import { isQuotaOrRateLimitMessage } from "../../src/server/harness/driver.js";

function encodeVarint(value: number): Uint8Array {
  const out: number[] = [];
  let v = value;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Uint8Array.from(out);
}

function encodeTag(field: number, wireType: number): Uint8Array {
  return encodeVarint(field * 8 + wireType);
}

function encodeLengthDelimited(field: number, payload: Uint8Array): Uint8Array {
  return Buffer.concat([encodeTag(field, 2), encodeVarint(payload.length), payload]);
}

function encodePlannerStep(
  options: { withToolCalls?: boolean; splitMerge?: boolean } = {},
): Uint8Array {
  const responseText = encodeLengthDelimited(1, Buffer.from("Done."));
  const toolCall = encodeLengthDelimited(7, encodeLengthDelimited(2, Buffer.from("run_command")));
  // Include a varint (field 2, wire 0), fixed64 (field 3, wire 1), and fixed32 (field 4, wire 5)
  // to prove non-length-delimited wire types are skipped cleanly.
  const scalars = Buffer.concat([
    encodeTag(2, 0),
    encodeVarint(42),
    encodeTag(3, 1),
    Buffer.alloc(8),
    encodeTag(4, 5),
    Buffer.alloc(4),
  ]);
  if (options.splitMerge) {
    return Buffer.concat([
      scalars,
      encodeLengthDelimited(20, responseText),
      encodeLengthDelimited(20, options.withToolCalls ? toolCall : responseText),
    ]);
  }
  const plannerBody = options.withToolCalls
    ? Buffer.concat([responseText, toolCall])
    : responseText;
  return Buffer.concat([scalars, encodeLengthDelimited(20, plannerBody)]);
}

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

  it("marks INVALID_THINKING_SIGNATURE as a broken session", () => {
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

  it("matches JSON-formatted QUOTA_EXHAUSTED, quotaResetTimeStamp, quotaResetDelay, and retryDelay", () => {
    const now = Date.parse("2026-11-29T12:00:00.000Z");

    const jsonQuota = evaluateAntigravityTurnOutcome(
      "end_turn",
      {
        type: 17,
        payload: Buffer.from(
          JSON.stringify({
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              details: [
                {
                  reason: "QUOTA_EXHAUSTED",
                  metadata: { quotaResetDelay: "2m30s" },
                },
              ],
            },
          }),
        ),
        reachedModel: false,
      },
      now,
    );
    expect(jsonQuota).toMatchObject({
      kind: "usage_limit",
      code: "QUOTA_EXHAUSTED",
      resetAt: "2026-11-29T12:02:30.000Z",
    });
    expect(jsonQuota?.message).toContain("Resets in 3m.");

    expect(
      parseAntigravityResetAt(
        '{"reason": "QUOTA_EXHAUSTED", "quotaResetTimeStamp": "2026-11-29T14:00:00Z"}',
        now,
      ),
    ).toBe("2026-11-29T14:00:00.000Z");
    expect(parseAntigravityResetAt('{"retryDelay":"45s"}', now)).toBe("2026-11-29T12:00:45.000Z");
    expect(parseAntigravityResetAt("quotaResetDelay:4m30sfoo", now)).toBeUndefined();
    expect(parseAntigravityResetAt('{"quotaResetDelay":"2m30s"}', null)).toBeUndefined();
    expect(parseAntigravityResetAt('{"quotaResetTimeStamp":"2026-11-29T14:00:00Z"}', null)).toBe(
      "2026-11-29T14:00:00.000Z",
    );
  });

  it("classifies 404 NOT_FOUND trajectory steps as non-broken provider errors", async () => {
    const errorPayload = Buffer.from(
      "Error 404, Message: Requested entity was not found., Status: NOT_FOUND",
    );

    expect(
      evaluateAntigravityTurnOutcome("end_turn", {
        type: 17,
        payload: errorPayload,
        reachedModel: true,
      }),
    ).toMatchObject({
      kind: "provider_error",
      code: "NOT_FOUND",
      brokenSession: false,
    });

    const unentitled = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: errorPayload,
      reachedModel: false,
    });
    expect(unentitled).toMatchObject({
      kind: "provider_error",
      code: "NOT_FOUND",
      brokenSession: false,
    });

    // End-to-end verification against native SQLite trajectory steps.
    const profileDir = mkdtempSync(join(tmpdir(), "wb-agy-404-"));
    dirs.push(profileDir);
    const convDir = join(profileDir, "antigravity-acp", "conversations");
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, "sess_404.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");

    const checkBeforeModel = await watchAntigravityPromptOutcome(profileDir, "sess_404");
    db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
      0,
      17,
      errorPayload,
    );
    expect(await checkBeforeModel("end_turn")).toMatchObject({
      kind: "provider_error",
      code: "NOT_FOUND",
      brokenSession: false,
    });

    const checkAfterModel = await watchAntigravityPromptOutcome(profileDir, "sess_404");
    db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
      1,
      15,
      encodePlannerStep(),
    );
    db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
      2,
      17,
      errorPayload,
    );
    db.close();

    expect(await checkAfterModel("end_turn")).toMatchObject({
      kind: "provider_error",
      code: "NOT_FOUND",
      brokenSession: false,
    });
  });

  it("decodes protobuf planner_response tool calls safely and rejects malformed wire payloads", () => {
    expect(antigravityPlannerStepHasToolCalls(encodePlannerStep({ withToolCalls: false }))).toBe(
      false,
    );
    expect(antigravityPlannerStepHasToolCalls(encodePlannerStep({ withToolCalls: true }))).toBe(
      true,
    );
    expect(
      antigravityPlannerStepHasToolCalls(
        encodePlannerStep({ withToolCalls: true, splitMerge: true }),
      ),
    ).toBe(true);
    // Missing planner_response field 20.
    expect(
      antigravityPlannerStepHasToolCalls(encodeLengthDelimited(5, Buffer.from("metadata"))),
    ).toBeUndefined();
    // Truncated varint, truncated length-delimited field, and unsupported wire type 3.
    expect(antigravityPlannerStepHasToolCalls(Uint8Array.from([0x80]))).toBeUndefined();
    expect(
      antigravityPlannerStepHasToolCalls(Uint8Array.from([0xa2, 0x01, 0x05, 0x01])),
    ).toBeUndefined();
    expect(antigravityPlannerStepHasToolCalls(Uint8Array.from([0x0b]))).toBeUndefined();
  });

  it("detects silent completed prompts only for retired DONE planner responses without tool calls", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "wb-agy-planner-final-"));
    dirs.push(profileDir);
    const convDir = join(profileDir, "antigravity-acp", "conversations");
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, "sess_final.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
    );

    // 1. DONE binary protobuf planner response without tool calls -> "completed" when retired, undefined otherwise.
    const checkFinal = await watchAntigravityPromptOutcome(profileDir, "sess_final");
    db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    ).run(0, 15, 3, 0, encodePlannerStep({ withToolCalls: false }));
    expect(await checkFinal("end_turn")).toBeUndefined();
    expect(await checkFinal("end_turn", { retired: true })).toBe("completed");

    // 2. DONE planner response WITH tool calls -> not final (still waiting on tools).
    const checkWithTools = await watchAntigravityPromptOutcome(profileDir, "sess_final");
    db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    ).run(1, 15, 3, 0, encodePlannerStep({ withToolCalls: true }));
    expect(await checkWithTools("end_turn", { retired: true })).toBeUndefined();

    // 3. In-progress planner response (status != 3) -> not final.
    const checkRunning = await watchAntigravityPromptOutcome(profileDir, "sess_final");
    db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    ).run(2, 15, 2, 0, encodePlannerStep({ withToolCalls: false }));
    expect(await checkRunning("end_turn", { retired: true })).toBeUndefined();

    // 4. Non-protobuf step_format (!= 0) -> not proven final.
    const checkNonProto = await watchAntigravityPromptOutcome(profileDir, "sess_final");
    db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    ).run(3, 15, 3, 1, Buffer.from("{}"));
    expect(await checkNonProto("end_turn", { retired: true })).toBeUndefined();

    // 5. Retired check on an error step omits relative quotaResetDelay but preserves absolute quotaResetTimeStamp.
    const checkRelErr = await watchAntigravityPromptOutcome(profileDir, "sess_final");
    db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    ).run(
      4,
      17,
      3,
      0,
      Buffer.from(
        'Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED {"reason":"QUOTA_EXHAUSTED","quotaResetDelay":"5m"}',
      ),
    );
    const relOutcome = await checkRelErr("end_turn", { retired: true });
    expect(relOutcome).toMatchObject({ kind: "usage_limit", code: "RESOURCE_EXHAUSTED" });
    expect(typeof relOutcome === "object" && relOutcome?.resetAt).toBeUndefined();

    const checkAbsErr = await watchAntigravityPromptOutcome(profileDir, "sess_final");
    db.prepare(
      "INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)",
    ).run(
      5,
      17,
      3,
      0,
      Buffer.from(
        'Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED {"reason":"QUOTA_EXHAUSTED","quotaResetTimeStamp":"2026-11-29T15:30:00Z"}',
      ),
    );
    expect(await checkAbsErr("end_turn", { retired: true })).toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-11-29T15:30:00.000Z",
    });
    db.close();

    // 6. Older schema with status column but no step_format column still detects DONE planner response.
    const legacyDbPath = join(convDir, "sess_legacy.db");
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
    );
    const checkLegacy = await watchAntigravityPromptOutcome(profileDir, "sess_legacy");
    legacyDb
      .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
      .run(0, 15, 3, Buffer.from("plain"));
    legacyDb.close();
    expect(await checkLegacy("end_turn", { retired: true })).toBe("completed");
  });

  it.each([
    [
      "INLINE_MEDIA_BUDGET_EXCEEDED",
      "agent failed: mediaresolve: request inline media budget exceeded: 21000000 > 20000000",
    ],
    [
      "INVALID_MEDIA",
      "Error 400, Message: Unable to process input: the file or media data is empty, corrupted, or malformed., Status: INVALID_ARGUMENT",
    ],
    [
      "INVALID_MEDIA",
      `INVALID_ARGUMENT (code 400): Bad request.\n${JSON.stringify({
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          details: [
            { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "INVALID_MEDIA" },
          ],
        },
      })}`,
    ],
  ])("marks a history the model refuses as broken: %s", (code, text) => {
    expect(
      evaluateAntigravityTurnOutcome("end_turn", {
        type: 17,
        payload: Buffer.from(text),
        reachedModel: false,
      }),
    ).toMatchObject({ code, brokenSession: true });
  });

  it.each([
    ["503", "\u001fZ503 (code 503): upstream connect error", "upstream connect error"],
    ["INVALID_ARGUMENT", "INVALID_ARGUMENT (code 400): Bad schema", "Bad schema"],
    [
      "STREAM_IDLE_TIMEOUT",
      "request failed: stream idle timeout",
      "Antigravity timed out waiting for a response from the server. Retry this turn.",
    ],
    [
      "NETWORK_ERROR",
      'request failed: Post "https://example.googleapis.com/v1": read: connection reset by peer2',
      "There was a network issue connecting to Antigravity. Retry this turn.",
    ],
  ])("names a %s failure", (code, text, message) => {
    expect(
      evaluateAntigravityTurnOutcome("end_turn", {
        type: 17,
        payload: Buffer.from(text),
        reachedModel: false,
      }),
    ).toMatchObject({ code, message, brokenSession: false });
  });

  const openLog = (name: string) => {
    const profileDir = mkdtempSync(join(tmpdir(), "wb-agy-log-"));
    dirs.push(profileDir);
    const convDir = join(profileDir, "antigravity-acp", "conversations");
    mkdirSync(convDir, { recursive: true });
    return { profileDir, dbPath: join(convDir, `${name}.db`) };
  };

  it("accepts a steered prompt's reply only after the agent has read that prompt", async () => {
    const { profileDir, dbPath } = openLog("sess_steer");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)");
    db.exec("ALTER TABLE steps ADD COLUMN step_payload BLOB");
    const step = (type: number) =>
      db.prepare("INSERT INTO steps (step_type, status) VALUES (?, 3)").run(type);
    step(14);
    const check = await watchAntigravityPromptOutcome(profileDir, "sess_steer", true);
    // The earlier work's last words.
    step(15);
    expect(await check("end_turn", { retired: true })).toBeUndefined();
    step(14);
    step(15);
    expect(await check("end_turn", { retired: true })).toBe("completed");
    db.close();
  });

  it("does not blame an earlier prompt's error on this one when the log was unreadable", async () => {
    const { profileDir, dbPath } = openLog("sess_unreadable");
    writeFileSync(dbPath, "not a database, and long enough for SQLite to look at its header");
    const check = await watchAntigravityPromptOutcome(profileDir, "sess_unreadable");
    rmSync(dbPath);
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    db.prepare("INSERT INTO steps VALUES (0, 17, ?)").run(Buffer.from("request failed"));
    db.close();
    expect(await check("end_turn")).toBeUndefined();
  });

  it("classifies quota and rate-limit messages consistently across driver, antigravity-driver, and antigravity-outcome", () => {
    for (const sample of [
      "RESOURCE_EXHAUSTED (code 429): quota exceeded",
      "HTTP 429 Too Many Requests",
      "RATE_LIMIT_EXCEEDED: slow down",
      "You have reached your Antigravity quota for this period.",
      "Usage limit reached",
      "You exceeded your current quota, please check your plan and billing details.",
      "429 status code (no body)",
      "status: 429",
      '{"code":429}',
      "Your quota will reset after 2h.",
    ]) {
      expect(isQuotaOrRateLimitMessage(sample), sample).toBe(true);
    }
    expect(isQuotaOrRateLimitMessage("Syntax error in prompt")).toBe(false);
    expect(isQuotaOrRateLimitMessage("You are close to your Drive storage quota.")).toBe(false);
    expect(isQuotaOrRateLimitMessage("Error 429 items found")).toBe(false);
    expect(isQuotaOrRateLimitMessage(undefined)).toBe(false);

    expect(extractAntigravityInlineError("⚠️ Too many requests, try again shortly.")).toContain(
      "Too many requests",
    );
    expect(
      extractAntigravityInlineError("⚠️ You are close to your Drive storage quota."),
    ).toBeUndefined();

    const quotaProjectError = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: Buffer.from(
        "Error 403, Message: Caller requires a quota project, Status: PERMISSION_DENIED",
      ),
      reachedModel: false,
    });
    expect(quotaProjectError?.kind).toBe("provider_error");

    const rateLimitOutcome = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: Buffer.from("Error 429, Message: Too many requests, Status: RESOURCE_EXHAUSTED"),
      reachedModel: false,
    });
    expect(rateLimitOutcome?.kind).toBe("usage_limit");

    const unstructuredQuotaOutcome = evaluateAntigravityTurnOutcome("end_turn", {
      type: 17,
      payload: Buffer.from("RATE_LIMIT_EXCEEDED while calling model"),
      reachedModel: false,
    });
    expect(unstructuredQuotaOutcome?.kind).toBe("usage_limit");
  });
});
