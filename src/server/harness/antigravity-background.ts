/*
 * Adapted from pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.
 * Source: apps/server/src/provider/acp/AntigravityChildWork.ts
 */
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { acpRecord } from "./json-rpc-stdio.js";
import { acpRecords, acpString, type AcpObject } from "./acp-protocol.js";
import { resolveSafeManagedPath } from "./antigravity-outcome.js";

/**
 * What an Antigravity session still runs behind a finished reply. Work it will answer by itself is
 * `awaited`. A daemon, such as a dev server, only has to be left running.
 */
export type AntigravityBackgroundWork = "awaited" | "daemon" | "none";

const NATIVE_ID = /^[\w-]+$/;
const MAX_FILE_BYTES = 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 2_000;
const MAX_DEPTH = 4;
const READ_CONCURRENCY = 16;

const TASK_STARTED = /^Tool is running as a background task with task id: (\S+)$/m;
const TASK_ENDED =
  /^\[Message\] .*?\bsender=(\S+).*? content=Task id "([^"]+)" (?:finished|was cancell?ed) with result:/;
/** The header of a system message. The lines after it can quote anything. */
const MESSAGE_HEADER = /^\[Message\] .*$/m;
const TASK_CANCELLED = /^Task "([^"]+)" cancelled\.\s*$/m;
/** agy writes one of these when a Stop or a restart ends every subagent and background task. */
const STOP_NOTICE = /^\[Notice\][^]*stopped due to (?:server restart|user force cancellation)/;
/** Transcript steps that are not the result of one of the planner's calls. */
const NON_RESULT_STEPS = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "ERROR_MESSAGE",
]);

/** Reads up to `maxBytes` from the end of a file that is not a link. */
async function readTail(path: string, maxBytes: number): Promise<{ text: string; whole: boolean }> {
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Not a file");
    const start = Math.max(0, info.size - maxBytes);
    const buffer = Buffer.alloc(info.size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return { text: buffer.toString("utf8", 0, bytesRead), whole: start === 0 };
  } finally {
    await handle.close();
  }
}

async function readRecord(path: string): Promise<AcpObject> {
  const { text, whole } = await readTail(path, MAX_FILE_BYTES);
  const record = whole ? acpRecord(JSON.parse(text)) : undefined;
  if (!record) throw new Error("Unreadable Antigravity record");
  return record;
}

/** Arguments are saved as JSON inside strings (`"true"`), and may be saved plainly. */
export const isTrue = (value: unknown) => value === true || value === "true";

/**
 * Commands the conversation started since `since` that have not reported back. agy never
 * rewrites the step that announced one: the end arrives later as a system message, or as the result
 * of a call that cancelled it.
 */
export function antigravityLiveTasks(transcript: string, since: number): AntigravityBackgroundWork {
  const live = new Map<string, "awaited" | "daemon">();
  let calls: AcpObject[] = [];
  let result = 0;
  let waking = false;
  const isRecent = (step: AcpObject) => Date.parse(acpString(step.created_at) ?? "") >= since;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let step: AcpObject | undefined;
    try {
      step = acpRecord(JSON.parse(line));
    } catch {
      // The tail can start inside a line, and the last one may still be being written.
      continue;
    }
    const type = acpString(step?.type);
    if (!step || !type || type === "CHECKPOINT") continue;
    const content = acpString(step.content) ?? "";
    waking = false;
    if (NON_RESULT_STEPS.has(type)) {
      calls = type === "PLANNER_RESPONSE" ? acpRecords(step.tool_calls) : [];
      result = 0;
      if (type !== "SYSTEM_MESSAGE") continue;
      const header = MESSAGE_HEADER.exec(content)?.[0] ?? "";
      // The task sends its own notice.
      const [, sender, task] = TASK_ENDED.exec(header) ?? [];
      if (task && sender === task) live.delete(task);
      // Until the planner answers it, a message has just woken the agent.
      waking = header !== "" && !header.includes("priority=MESSAGE_PRIORITY_LOW") && isRecent(step);
      continue;
    }
    const call = calls[result++];
    if (call?.name === "manage_task") {
      const cancelled = TASK_CANCELLED.exec(content)?.[1];
      if (cancelled) live.delete(cancelled);
      continue;
    }
    if (acpString(step.status) !== "RUNNING") continue;
    const task = TASK_STARTED.exec(content)?.[1];
    // Work from an earlier agent process died with it.
    if (!task || !isRecent(step)) continue;
    live.set(task, isTrue(acpRecord(call?.args)?.IsDaemon) ? "daemon" : "awaited");
  }
  const kinds = [...live.values()];
  return waking || kinds.includes("awaited") ? "awaited" : kinds.length ? "daemon" : "none";
}

interface InboxMessage {
  sender?: string;
  /** The conversation a system notice is about. */
  about?: string;
  high: boolean;
  unread: boolean;
  content: string;
  at: number;
}

/**
 * Reads the work a session still has running, from the state agy keeps beside its conversation. ACP
 * reports a subagent's launch as finished at once and never mentions its work again. Throws when
 * that state exists and cannot be read, so a caller never takes unknown work for no work.
 */
export async function readAntigravityBackgroundWork({
  profileDir,
  sessionId,
  since,
}: {
  profileDir: string | undefined;
  sessionId: string;
  /** Ignores work from before this time, in clock milliseconds. */
  since: number;
}): Promise<AntigravityBackgroundWork> {
  if (!profileDir || !NATIVE_ID.test(sessionId)) return "none";
  const root = await realpath(profileDir).catch(() => undefined);
  if (!root) return "none";

  const locate = (id: string, rest: readonly string[], kind: "file" | "directory") =>
    resolveSafeManagedPath(
      root,
      ["antigravity-acp", "brain", id, ".system_generated", ...rest],
      kind,
    );

  const jsonNames = async (directory: string) => {
    return (await readdir(directory)).filter((name) => name.endsWith(".json"));
  };

  /** Runs `read` on every name, a few at a time. */
  async function readEach<T>(names: readonly string[], read: (name: string) => Promise<T>) {
    if (names.length > MAX_ENTRIES) throw new Error("Too many Antigravity records");
    const records: T[] = [];
    for (let offset = 0; offset < names.length; offset += READ_CONCURRENCY)
      records.push(
        ...(await Promise.all(names.slice(offset, offset + READ_CONCURRENCY).map(read))),
      );
    return records;
  }

  async function inbox(id: string): Promise<InboxMessage[]> {
    const directory = await locate(id, ["messages"], "directory");
    if (!directory) return [];
    const names = await jsonNames(directory.path);
    // `read.json` holds the read receipts.
    const receipts = names.includes("read.json")
      ? await readRecord(join(directory.path, "read.json"))
      : {};
    const files: string[] = [];
    for (const name of names) {
      // agy writes a message once, so an old file is about work that is long over.
      if (name === "read.json") continue;
      const info = await lstat(join(directory.path, name));
      if (info.mtimeMs >= since) files.push(name);
    }
    return readEach(files, async (name) => {
      const message = await readRecord(join(directory.path, name));
      const at = Date.parse(acpString(message.timestamp) ?? "");
      const sender = acpString(message.sender);
      const about = acpString(acpRecord(message.sourceMetadata)?.conversationId);
      return {
        ...(sender !== undefined ? { sender } : {}),
        ...(about !== undefined ? { about } : {}),
        high: message.priority === "MESSAGE_PRIORITY_HIGH",
        unread: receipts[name.slice(0, -5)] !== true,
        content: acpString(message.content) ?? "",
        at: Number.isFinite(at) ? at : 0,
      };
    });
  }

  /** Swarm workers report to a shared board, so the roster says which of them are at work. */
  async function swarm(id: string): Promise<Map<string, boolean>> {
    const file = await locate(id, ["swarm", "members.json"], "file");
    const members = new Map<string, boolean>();
    if (!file) return members;
    const roster = acpRecord((await readRecord(file.path)).members) ?? {};
    for (const entry of Object.values(roster)) {
      const member = acpRecord(entry);
      const child = acpString(member?.conversation_id);
      if (!member || !child || child === id) continue;
      members.set(
        child,
        member.killed !== true &&
          member.wake_mode === "working" &&
          (member.desired_state ?? "RUNNING") === "RUNNING" &&
          (member.phase ?? "RUNNING") === "RUNNING",
      );
    }
    return members;
  }

  async function workOf(ancestors: readonly string[]): Promise<AntigravityBackgroundWork> {
    const id = ancestors.at(-1)!;
    const [transcript, messages, roster] = await Promise.all([
      locate(id, ["logs", "transcript.jsonl"], "file"),
      inbox(id),
      swarm(id),
    ]);
    // A message that wakes the agent, waiting for it to look.
    if (messages.some(({ unread, high, at }) => unread && high && at >= since)) return "awaited";
    const tasks = transcript
      ? antigravityLiveTasks((await readTail(transcript.path, TRANSCRIPT_TAIL_BYTES)).text, since)
      : "none";
    if (tasks === "awaited") return "awaited";
    let work: AntigravityBackgroundWork = tasks;

    const children = await locate(id, ["subagents"], "directory");
    if (!children || ancestors.length > MAX_DEPTH) return work;
    const stoppedAt = Math.max(
      0,
      ...messages
        .filter(
          ({ sender, about, content }) =>
            sender === "system" && !about && STOP_NOTICE.test(content),
        )
        .map(({ at }) => at),
    );
    for (const name of await jsonNames(children.path)) {
      const child = name.slice(0, -5);
      if (!NATIVE_ID.test(child) || ancestors.includes(child)) continue;
      const record = await readRecord(join(children.path, name));
      if (record.state === "SUBAGENT_STATE_KILLED") continue;
      // agy keeps a child ALIVE after it reports. It is at work from an instruction to its next
      // report, which the runtime writes for it when it ends its turn without one.
      const instructedAt = Math.max(
        0,
        ...(await inbox(child))
          .filter(({ sender }) => sender !== undefined && ancestors.includes(sender))
          .map(({ at }) => at),
      );
      if (instructedAt < since || instructedAt <= stoppedAt) continue;
      const reportedAt = Math.max(
        0,
        ...messages
          .filter(({ sender, about }) => (sender === "system" ? about : sender) === child)
          .map(({ at }) => at),
      );
      if (roster.has(child) ? roster.get(child) : instructedAt > reportedAt) return "awaited";
      // A report can be an interim one, while the child's own commands and children go on.
      const nested = await workOf([...ancestors, child]);
      if (nested === "awaited") return "awaited";
      if (nested === "daemon") work = "daemon";
    }
    return work;
  }

  return workOf([sessionId]);
}
