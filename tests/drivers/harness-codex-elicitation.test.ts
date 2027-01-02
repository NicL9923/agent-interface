// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { createCodexDriver } from "../../src/server/harness/codex-driver.js";
import type { HarnessEvent } from "../../src/server/harness/driver.js";

const fixture = fileURLToPath(
  new URL("../fixtures/harness/codex-mock-server.mjs", import.meta.url),
);
const form = {
  mode: "form",
  message: "Plan the meeting",
  requestedSchema: {
    type: "object",
    properties: {
      location: {
        type: "string",
        description: "Where?",
        oneOf: [
          { const: "h", title: "Home" },
          { const: "o", title: "Office" },
        ],
      },
      team: { type: "boolean", description: "Include the team?" },
    },
    required: ["location", "team"],
  },
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

async function ask(params: object, noTools = false) {
  const cwd = mkdtempSync(join(tmpdir(), "codex-form-"));
  const log = join(cwd, "wire.ndjson");
  const session = await createCodexDriver({
    command: process.execPath,
    args: [fixture, "app-server"],
    env: { CODEX_MOCK_SCENARIO: "elicitation", CODEX_MOCK_WIRE: log },
  }).openSession({
    cwd,
    botId: "test",
    model: "gpt-6-sol",
    sessionKey: "test",
    fullPermissions: true,
    noTools: noTools || undefined,
  });
  cleanup.push(async () => {
    await session.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const events: HarnessEvent[] = [];
  session.events((event) => events.push(event));
  await session.startTurn({ turnId: "local", text: JSON.stringify(params) });
  await expect
    .poll(() => events.some((e) => e.type === "question.asked" || e.type === "turn.completed"))
    .toBe(true);
  const question = events.find((e) => e.type === "question.asked");
  return {
    question,
    session,
    response: async () => {
      await expect.poll(() => events.some((e) => e.type === "turn.completed")).toBe(true);
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((message) => message.id === "form-1");
    },
  };
}

it("binds a thread-only MCP form to the active turn and returns typed answers", async () => {
  const { session, question, response } = await ask({ ...form, turnId: null });
  expect(question).toMatchObject({
    turnId: "local",
    requiresPerson: true,
    title: "calendar",
    prompt: "Plan the meeting",
    questions: [
      { id: "location", question: "Where?", options: ["Home", "Office"] },
      { id: "team", question: "Include the team?", options: ["Yes", "No"] },
    ],
  });
  await session.answerQuestion(question!.requestId, {
    location: "Office",
    team: "No",
    extra: "unrequested",
  });
  expect((await response()).result).toEqual({
    action: "accept",
    content: { location: "o", team: false },
  });
});

it("cancels an incomplete required form instead of sending partial answers", async () => {
  const { session, question, response } = await ask(form);
  expect(question).toBeDefined();
  await session.answerQuestion(question!.requestId, { team: "Yes" });
  expect((await response()).result).toEqual({ action: "cancel" });
});

it("does not accept a required empty selection when nobody can answer", async () => {
  const { session, question, response } = await ask({
    ...form,
    requestedSchema: {
      type: "object",
      properties: {
        slots: { type: "array", items: { type: "string", enum: ["morning", "evening"] } },
      },
      required: ["slots"],
    },
  });
  expect(question).toBeDefined();
  await session.answerQuestion(question!.requestId, {});
  expect((await response()).result).toEqual({ action: "cancel" });
});

it.each([
  ["wrong thread", { threadId: "other", turnId: null }],
  ["stale turn", { turnId: "past" }],
  ["missing server name", { serverName: "" }],
  ["missing message", { message: "" }],
  ["malformed schema", { requestedSchema: { ...form.requestedSchema, type: "array" } }],
  ["URL", { mode: "url", url: "https://example.invalid/" }],
  [
    "unsupported field",
    { requestedSchema: { type: "object", properties: { nested: { type: "object" } } } },
  ],
  ["no-tools turn", {}],
] as const)("cancels %s request without presenting a question", async (label, override) => {
  const { question, response } = await ask({ ...form, ...override }, label === "no-tools turn");
  expect(question).toBeUndefined();
  expect((await response()).result).toEqual({ action: "cancel" });
});

it("flags Codex releases below the supported app-server contract", async () => {
  const driver = createCodexDriver({
    command: process.execPath,
    versionArgs: ["-e", "console.log('codex-cli 0.155.0')"],
  });
  expect(await driver.probe()).toMatchObject({
    available: false,
    version: "0.155.0",
    reason: expect.stringContaining("0.156.0"),
  });
});
