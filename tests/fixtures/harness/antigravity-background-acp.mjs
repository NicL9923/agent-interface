#!/usr/bin/env node
// A fake `agy acp` that leaves work running behind its reply, with the wire order and the on-disk
// records of agy 1.6. A prompt stays unanswered while such work runs, and the agent speaks again by
// itself when it ends.
//
// A prompt picks its scenario from its text: "command", "another" (a second command), "daemon",
// "subagent", "settled" (the prompt is answered while the command still runs), "settled, then a tool"
// (the woken agent uses a slow tool first), "wedged" (never answered), "broken", otherwise an
// immediate "5".
// Creating the file named by MOCK_RELEASE ends the background work.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const SESSION = "s-background";
const { MOCK_LOG, MOCK_RELEASE } = process.env;
const argv = process.argv.slice(2);
const app = join(argv[argv.indexOf("--gemini-dir") + 1], "antigravity-acp");
const generated = (id) => join(app, "brain", id, ".system_generated");
const log = (entry) => appendFileSync(MOCK_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (fields) =>
  send({ method: "session/update", params: { sessionId: SESSION, update: fields } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (path, value) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

mkdirSync(join(app, "conversations"), { recursive: true });
const db = new DatabaseSync(join(app, "conversations", `${SESSION}.db`));
db.exec(
  "PRAGMA busy_timeout = 1000; CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
);
const USER_INPUT = 14;
const PLANNER = 15;
const ERROR = 17;
const SYSTEM = 90;
/** `planner_response` (field 20) holding only `response` (field 1). */
const FINAL_REPLY = Buffer.from([0xa2, 0x01, 0x03, 0x0a, 0x01, 0x2e]);
const step = (type, payload = Buffer.alloc(0)) =>
  db
    .prepare("INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, 3, 0, ?)")
    .run(type, payload);

let open;
const settle = () => {
  if (open !== undefined) send({ id: open, result: { stopReason: "end_turn" } });
  open = undefined;
};
const reply = (text) => {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  step(PLANNER, FINAL_REPLY);
  update({ sessionUpdate: "usage_update", used: 500, size: 100_000 });
};
const transcript = (...lines) => {
  const logs = join(generated(SESSION), "logs");
  mkdirSync(logs, { recursive: true });
  for (const line of lines)
    appendFileSync(
      join(logs, "transcript.jsonl"),
      `${JSON.stringify({ created_at: new Date().toISOString(), ...line })}\n`,
    );
};
const command = (status, extra = {}, toolCallId = "call-build") => ({
  sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
  toolCallId,
  title: "make build",
  kind: "execute",
  status,
  rawInput: { CommandLine: "make build", ...extra },
});

let working = false;
async function released() {
  working = true;
  while (!existsSync(MOCK_RELEASE)) await sleep(10);
  working = false;
  step(SYSTEM);
}
async function finishCommand(toolCallId, text) {
  await released();
  const settled = text.startsWith("settled");
  if (settled)
    transcript({
      type: "SYSTEM_MESSAGE",
      content: `[Message] timestamp=now sender=${SESSION}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${SESSION}/task-2" finished with result:\n`,
    });
  update({ ...command("completed", {}, toolCallId), rawOutput: { output: "built" } });
  await sleep(30);
  if (text.endsWith("tool")) {
    const search = { toolCallId: "call-search", title: "Search", kind: "search" };
    transcript({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "search_web", args: {} }] });
    update({ ...search, sessionUpdate: "tool_call", status: "in_progress" });
    await sleep(500);
    update({ ...search, sessionUpdate: "tool_call_update", status: "completed" });
  }
  reply("\n\nFINISHED");
  if (settled) transcript({ type: "PLANNER_RESPONSE" });
  settle();
  log({ finished: true });
}

async function prompt(id, text) {
  log({ prompt: text });
  step(USER_INPUT);
  // agy answers a prompt as soon as a newer one arrives.
  settle();
  open = id;
  if (text === "command" || text === "another" || text.startsWith("settled")) {
    const callId = text === "another" ? "call-another" : "call-build";
    update(command("in_progress", {}, callId));
    if (text.startsWith("settled"))
      transcript(
        { type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: {} }] },
        {
          type: "GENERIC",
          status: "RUNNING",
          content: `Created At: now\nTool is running as a background task with task id: ${SESSION}/task-2\nTask Description: make build`,
        },
        { type: "PLANNER_RESPONSE" },
      );
    void finishCommand(callId, text);
    reply("WAITING");
    if (text.startsWith("settled")) settle();
  } else if (text === "daemon") {
    update(command("in_progress", { IsDaemon: true }));
    reply("STARTED");
  } else if (text === "subagent") {
    const launch = { sessionUpdate: "tool_call", toolCallId: "call-child", title: "Run invoke_subagent", kind: "other" };
    update({ ...launch, status: "in_progress" });
    update({ ...launch, sessionUpdate: "tool_call_update", status: "completed" });
    write(join(generated(SESSION), "subagents", "child-1.json"), {
      conversationId: "child-1",
      state: "SUBAGENT_STATE_ALIVE",
    });
    write(join(generated("child-1"), "messages", "m1.json"), {
      sender: SESSION,
      priority: "MESSAGE_PRIORITY_HIGH",
      timestamp: new Date().toISOString(),
    });
    write(join(generated("child-1"), "messages", "read.json"), { m1: true });
    void released().then(() => {
      write(join(generated(SESSION), "messages", "read.json"), { r1: true });
      write(join(generated(SESSION), "messages", "r1.json"), {
        sender: "child-1",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: new Date(Date.now() + 5).toISOString(),
      });
      reply("\n\nFINISHED");
      settle();
    });
    reply("WAITING");
  } else if (text === "broken") {
    step(ERROR, Buffer.from("mediaresolve: request inline media budget exceeded"));
    settle();
  } else {
    reply("5");
    if (!working && text !== "wedged") settle();
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } });
  else if (method === "session/new" || method === "session/load" || method === "session/resume")
    send({ id, result: { sessionId: SESSION, configOptions: [] } });
  else if (method === "session/prompt") void prompt(id, params.prompt.at(-1).text);
  else if (method === "session/cancel") log({ cancel: true });
  else if (id !== undefined) send({ id, result: {} });
}
