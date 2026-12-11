import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { Store } from "../src/server/store.js";
import {
  compactToolMessage,
  previewText,
  TOOL_PREVIEW_CHARS,
  TOOL_PREVIEW_LIMIT,
} from "../src/server/tool-preview.js";
import { receipt } from "../src/shared/discovery.js";
import type { Conversation, Message, Runtime, ToolCall } from "../src/shared/types.js";
import { fakeRuntime, localLogin } from "./helpers/server.js";

const origin = "http://127.0.0.1:3000";
const secret = "zq-ledger",
  secretName = "Moonlit Saddle Ledger";
const long = (word: string, length = 2_000) => word.repeat(Math.ceil(length / word.length));

const settled = (id: string, overrides: Partial<ToolCall> = {}): ToolCall => ({
  id,
  name: "terminal",
  status: "completed",
  arguments: JSON.stringify({ command: "ls -la" }),
  result: long("line of output\n"),
  startedAt: "2026-12-01T10:00:00.000Z",
  completedAt: "2026-12-01T10:00:02.000Z",
  ...overrides,
});
const toolRow = (id: string, call: ToolCall, extra: Partial<Message> = {}): Message => ({
  id,
  role: "tool",
  text: call.result ?? call.error ?? "",
  toolName: call.name,
  toolCall: call,
  ...extra,
});

describe("tool previews", () => {
  it("leaves fields at the limit whole and cuts longer plain text to its start", () => {
    const edge = "x".repeat(TOOL_PREVIEW_LIMIT);
    expect(previewText(edge)).toBe(edge);
    const text = long("abc ");
    expect(previewText(text)).toBe(`${text.slice(0, TOOL_PREVIEW_CHARS)}…`);
    // A JSON array or string is not an object the receipts read, so it is cut as text.
    const array = JSON.stringify(Array.from({ length: 200 }, (_, n) => n));
    expect(previewText(array)).toBe(`${array.slice(0, TOOL_PREVIEW_CHARS)}…`);
  });

  it("keeps a JSON result an object whose outcome and links the folded receipts read the same", () => {
    const output = long("compiling module\n", 6_000);
    const cases = [
      { output, exit_code: 2, url: `https://ci.example.test/${"r".repeat(300)}` },
      { stdout: output, nested: { deep: output }, success: false, error: long("trace ", 900) },
      { ok: true, html_url: "https://github.example.test/pr/1", body: output },
    ];
    for (const value of cases) {
      const full = JSON.stringify(value);
      const preview = previewText(full);
      expect(preview.length).toBeLessThan(full.length);
      const parsed = JSON.parse(preview) as Record<string, unknown>;
      // Outcome fields come first, and links stay whole even past the preview length.
      expect(Object.keys(parsed)[0]).toMatch(/^(success|ok|error|exit_code|url|html_url)$/);
      const call = settled("c", { result: full });
      const shown = receipt({ ...call, result: preview });
      const whole = receipt(call);
      expect([shown.label, shown.failed, shown.links]).toEqual([
        whole.label,
        whole.failed,
        whole.links,
      ]);
    }
    const parsed = JSON.parse(previewText(JSON.stringify(cases[1])));
    expect(parsed.stdout).toBe(`${output.slice(0, TOOL_PREVIEW_CHARS)}…`);
    expect(parsed.nested).toMatch(/^\{"deep":"compiling module.*…$/s);
  });

  it("stops adding other fields at the limit but never drops an outcome field", () => {
    const fields = Object.fromEntries(
      Array.from({ length: 40 }, (_, n) => [`field${n}`, long("v", 100)]),
    );
    const preview = JSON.parse(previewText(JSON.stringify({ ...fields, exit_code: 1 })));
    expect(preview.exit_code).toBe(1);
    expect(Object.keys(preview).length).toBeLessThan(10);
    expect(JSON.stringify(preview).length).toBeLessThanOrEqual(TOOL_PREVIEW_LIMIT + 120);
  });

  it("cuts a settled call and the tool row text that repeats its result, and marks it compacted", () => {
    const call = settled("c", { arguments: JSON.stringify({ path: long("/very/long/path") }) });
    const compacted = compactToolMessage(toolRow("m", call));
    expect(compacted.toolCall).toMatchObject({
      id: "c",
      name: "terminal",
      status: "completed",
      startedAt: call.startedAt,
      completedAt: call.completedAt,
      compacted: true,
    });
    expect(compacted.toolCall!.result).toBe(previewText(call.result!));
    expect(compacted.text).toBe(compacted.toolCall!.result);
    expect(JSON.parse(compacted.toolCall!.arguments!).path).toMatch(/…$/);
    // The error is never cut: receipts show it whole.
    const failed = settled("f", { status: "failed", error: long("Error: ", 900) });
    expect(compactToolMessage(toolRow("m", failed)).toolCall!.error).toBe(failed.error);
  });

  it("sends short calls, running calls and calls the apps parse exactly as they are", () => {
    const keep = [
      toolRow("short", settled("s", { result: "done" })),
      toolRow("running", settled("r", { status: "running" })),
      toolRow("handoff", settled("h", { name: "message_agent" })),
      toolRow("mcp-handoff", settled("m", { name: "wildbots/message_bot" })),
      toolRow("batch", settled("b", { name: "message_agent, web_search" })),
      toolRow("t3", settled("t", { name: "mcp__t3-code__t3_thread_launch" })),
      toolRow("agent", settled("a"), { origin: { kind: "agent", visibility: "activity" } }),
      { id: "plain", role: "tool", text: long("plain ") } satisfies Message,
    ];
    for (const message of keep) expect(compactToolMessage(message)).toBe(message);
  });
});

describe("tool calls saved in transcripts", () => {
  it("finds a call by the message that holds it, or else the latest holding it", () => {
    const store = new Store(":memory:");
    store.transcripts.appendMessages(
      "bot",
      [
        toolRow("first", settled("call-1", { result: "first run" })),
        { id: "between", role: "assistant", text: "ok" },
        toolRow("second", settled("call-1", { result: "second run" })),
      ],
      "harness",
    );
    expect(store.transcripts.toolCallMessage("bot", "call-1")?.toolCall?.result).toBe("second run");
    expect(store.transcripts.toolCallMessage("bot", "call-1", "first")?.toolCall?.result).toBe(
      "first run",
    );
    // A message that holds another call, another assistant's history, or no message at all finds nothing.
    expect(store.transcripts.toolCallMessage("bot", "call-2", "first")).toBeUndefined();
    expect(store.transcripts.toolCallMessage("bot", "call-1", "between")).toBeUndefined();
    expect(store.transcripts.toolCallMessage("other", "call-1")).toBeUndefined();
    expect(store.transcripts.toolCallMessage("bot", "call-1", "gone")).toBeUndefined();
  });
});

describe("conversation previews and whole tool calls over HTTP", () => {
  const apps: { close(): unknown }[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  const terminal = settled("call-term");
  // The private assistant is named only past the preview's end, so only redaction of the whole call hides it.
  const leaky = settled("call-leak", {
    name: "web_search",
    result: `${long("results ", 1_200)} ${secretName} balance 42`,
  });
  const redacted = {
    arguments: JSON.stringify({ target: "another member's assistant" }),
    result: undefined,
    error: undefined,
  };
  const running = settled("call-live", { status: "running", result: long("partial ") });
  const history: Message[] = [
    { id: "prompt", role: "user", text: "List the files" },
    toolRow("row-term", terminal),
    toolRow("row-leak", leaky),
    { id: "reply", role: "assistant", text: "Done." },
  ];

  async function setup(members: Partial<Runtime> = {}) {
    const asked: string[] = [];
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () =>
        ["family", secret].map((id) => ({
          id,
          name: id === secret ? secretName : "Family Helper",
          model: "test",
          shared: id === "family",
          activity: "idle" as const,
        })),
      conversation: async (botId): Promise<Conversation> => {
        asked.push(`conversation:${botId}`);
        return {
          botId,
          messages: history,
          activity: { state: "working" },
          files: [],
          toolCalls: [running],
        };
      },
      toolCallMessage: async (botId, callId, messageId) => {
        asked.push(`toolCallMessage:${botId}:${callId}:${messageId ?? ""}`);
        return history.find(
          (message) =>
            message.toolCall?.id === callId &&
            (messageId === undefined || message.id === messageId),
        );
      },
      ...members,
    });
    const created = await createApp(
      loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
      runtime,
      { background: false },
    );
    apps.push(created.app);
    created.store.presentations.savePresentation(secret, { shared: false, ownerId: "local-one" });
    created.store.presentations.savePresentation("family", { shared: true });
    const owner = await localLogin(created.app, origin, "one"),
      member = await localLogin(created.app, origin, "two");
    const get = async (url: string, headers = member) => {
      const response = await created.app.inject({ url, headers });
      return { status: response.statusCode, body: response.body, json: response.json() };
    };
    return { ...created, asked, owner, member, get };
  }

  it("answers whole calls by default, so older apps read what they always did", async () => {
    const s = await setup();
    const page = await s.get("/api/bots/family/conversation");
    expect(page.status).toBe(200);
    const term = page.json.messages.find((m: Message) => m.id === "row-term");
    expect(term).toEqual(toolRow("row-term", terminal));
  });

  it("sends previews of settled calls on request and keeps the running turn's calls whole", async () => {
    const s = await setup();
    const full = await s.get("/api/bots/family/conversation?turns=5");
    const page = await s.get("/api/bots/family/conversation?turns=5&compactTools=1");
    expect(page.status).toBe(200);
    const term = page.json.messages.find((m: Message) => m.id === "row-term") as Message;
    expect(term.toolCall).toEqual({
      ...terminal,
      result: previewText(terminal.result!),
      compacted: true,
    });
    expect(term.text).toBe(term.toolCall!.result);
    expect(page.json.toolCalls).toEqual([running]);
    // Everything else on the page is the same read.
    const strip = (messages: Message[]) => messages.map(({ id, role }) => ({ id, role }));
    expect(strip(page.json.messages)).toEqual(strip(full.json.messages));
    expect(page.body.length).toBeLessThan(full.body.length / 2);
    expect((await s.get("/api/bots/family/conversation?compactTools=yes")).status).toBe(400);
  });

  it("redacts the whole call before cutting it, in the preview and in the whole call", async () => {
    const s = await setup();
    const page = await s.get("/api/bots/family/conversation?compactTools=1");
    expect(page.body).not.toContain(secretName);
    const preview = page.json.messages.find((m: Message) => m.id === "row-leak") as Message;
    expect(preview.toolCall).toEqual({ ...leaky, ...redacted });
    const whole = await s.get("/api/bots/family/tool-calls/call-leak?messageId=row-leak");
    expect(whole.status).toBe(200);
    expect(whole.body).not.toContain(secretName);
    expect(whole.body).not.toContain("42");
    expect(whole.json).toEqual({ ...leaky, ...redacted });
    // The private assistant's owner sees it.
    const own = await s.get("/api/bots/family/tool-calls/call-leak", s.owner);
    expect(own.json).toEqual(leaky);
  });
  it("answers one saved call whole, as it is, for the message named", async () => {
    const s = await setup();
    const whole = await s.get("/api/bots/family/tool-calls/call-term?messageId=row-term");
    expect([whole.status, whole.json]).toEqual([200, terminal]);
    expect(s.asked).toContain("toolCallMessage:family:call-term:row-term");
    expect(s.asked.filter((a) => a.startsWith("conversation:"))).toEqual([]);
  });

  it("answers 404 for a call the conversation does not hold, or a message holding another call", async () => {
    const s = await setup();
    for (const url of [
      "/api/bots/family/tool-calls/call-missing",
      "/api/bots/family/tool-calls/call-term?messageId=row-leak",
      "/api/bots/family/tool-calls/call-live",
    ]) {
      const missing = await s.get(url);
      expect([url, missing.status, missing.json.code]).toEqual([url, 404, "tool_call_not_found"]);
    }
    // A runtime that answers a message holding another call is not trusted.
    const lying = await setup({ toolCallMessage: async () => history[1] });
    const refused = await lying.get("/api/bots/family/tool-calls/call-leak");
    expect([refused.status, refused.json.code]).toEqual([404, "tool_call_not_found"]);
  });

  it("answers another member's private assistant exactly like an unknown one, before reading", async () => {
    const s = await setup();
    for (const botId of [secret, "made-up"]) {
      const refused = await s.get(`/api/bots/${botId}/tool-calls/call-term`);
      expect([refused.status, refused.json.code]).toEqual([404, "assistant_not_found"]);
    }
    expect(s.asked).toEqual([]);
    const signedOut = await s.app.inject({ url: "/api/bots/family/tool-calls/call-term" });
    expect(signedOut.statusCode).toBe(401);
    // Its owner reads it.
    expect((await s.get(`/api/bots/${secret}/tool-calls/call-term`, s.owner)).status).toBe(200);
  });

  it("finds the call in the whole history when the runtime cannot look one up", async () => {
    const s = await setup({ toolCallMessage: undefined });
    const whole = await s.get("/api/bots/family/tool-calls/call-term");
    expect([whole.status, whole.json]).toEqual([200, terminal]);
    expect(s.asked).toEqual(["conversation:family"]);
    const elsewhere = await s.get("/api/bots/family/tool-calls/call-term?messageId=row-leak");
    expect(elsewhere.status).toBe(404);
  });
});
