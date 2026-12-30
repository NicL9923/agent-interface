import { describe, expect, it } from "vitest";
import {
  handoffTarget,
  isActivityMessage,
  isBotHandoffTool,
  isConversationReply,
  isProgressLine,
  messageOrigin,
  withMessageOrigins,
} from "../../src/shared/message-origin";
import { watchReplies } from "../../src/app/reply-announcement";
import { formatCronDeliveryPrefix } from "../../src/shared/routine-runs";
import type { Message } from "../../src/shared/types";

const cron =
  '[Cronjob "[bot:kimberly] Bunny care & gentle daily plan" output — scheduled job, not the user. Review it, act on anything that needs action, and summarize for the chat.]\n\nTop up hay.';
const user = (text: string, id = "u"): Message => ({ id, role: "user", text });
describe("message provenance", () => {
  it("keeps the cron handoff inspectable and the scheduled answer visible, then resets for a human", () => {
    const rows = withMessageOrigins([
      user(cron),
      { id: "scheduled", role: "assistant", text: "Check the bunnies first." },
      user("What about lunch?", "human"),
      { id: "answer", role: "assistant", text: "Soup." },
    ]);
    expect(rows.map((row) => row.origin?.visibility)).toEqual([
      "activity",
      "conversation",
      undefined,
      undefined,
    ]);
    expect(rows[1]!.origin).toMatchObject({
      kind: "scheduled",
      title: "[bot:kimberly] Bunny care & gentle daily plan",
    });
    expect(rows[0]!.text).toBe(cron);
  });
  it("preserves unknown external messages and human-authored lookalikes", () => {
    for (const text of [
      "Hi from Desktop",
      "[Cronjob] arbitrary text",
      "I saw a Message from 🤖 Planner: yesterday",
    ])
      expect(isActivityMessage(user(text))).toBe(false);
    expect(isActivityMessage({ ...user(cron), sender: { id: "one", name: "Nicolas" } })).toBe(
      false,
    );
  });
  it("honors structured provenance and keeps bot replies and diagnostics in activity", () => {
    const prompt = user("Native delivery");
    prompt.origin = { kind: "agent", visibility: "activity", name: "Ledger", handle: "ledger" };
    const rows = withMessageOrigins([
      prompt,
      { id: "reply", role: "assistant", text: "Balance 42" },
    ]);
    expect(rows.every(isActivityMessage)).toBe(true);
  });
  it("shows resumed answers while collapsing the resume prompt", () => {
    const prompt = user("Resume the interrupted turn.");
    prompt.origin = { kind: "process", visibility: "activity" };
    const rows = withMessageOrigins([
      prompt,
      { id: "answer", role: "assistant", text: "The report is complete." },
    ]);
    expect(rows.map(isActivityMessage)).toEqual([true, false]);
  });
  it("keeps bot handoffs separate from delegation, including tool batches and MCP prefixes", () => {
    for (const name of [
      "message_bot",
      "message_agent",
      " message_bot ",
      "mcp__wildbots__message_bot",
      "mcp__wildbots__message_agent",
      "wildbots/message_bot",
      "wildbots/message_agent",
      "mcp_wildbots_message_bot",
      "mcp_wildbots_message_agent",
    ]) {
      expect(isBotHandoffTool(name), name).toBe(true);
    }
    for (const name of [
      "",
      "delegate_task",
      "message_bot_v2",
      "xmessage_bot",
      "a/b/message_bot",
      "mcp__a/b__message_bot",
    ]) {
      expect(isBotHandoffTool(name), name).toBe(false);
    }
    expect(handoffTarget(JSON.stringify({ botId: "planner", message: "Hi" }))).toBe("planner");
    expect(handoffTarget(JSON.stringify({ target: "ranch", message: "Hi" }))).toBe("ranch");
    expect(handoffTarget({ botId: " planner ", target: "ranch" })).toBe("planner");
    expect(handoffTarget({ botId: "  ", target: "ranch" })).toBe("ranch");
    expect(handoffTarget("{bad json")).toBeUndefined();
    expect(handoffTarget(undefined)).toBeUndefined();
    for (const toolName of [
      "message_agent, web_search",
      "message_bot",
      "mcp__wildbots__message_bot",
      "wildbots/message_bot, web_search",
    ]) {
      expect(messageOrigin({ id: "dm", role: "tool", text: "", toolName })?.kind, toolName).toBe(
        "agent",
      );
    }
    expect(
      messageOrigin({ id: "child", role: "tool", text: "", toolName: "delegate_task" })?.kind,
    ).toBe("subagent");
  });
  it("does not announce diagnostic activity but announces the useful scheduled answer", () => {
    const base = {
      botId: "kimberly",
      activity: { state: "idle" as const },
      approvals: [],
      files: [],
      draft: null,
      readPosition: null,
    };
    const diagnostic: Message = {
      id: "d",
      role: "assistant",
      text: "Internal failure details",
      origin: { kind: "diagnostic", visibility: "activity" },
    };
    expect(watchReplies({}, { ...base, messages: [diagnostic] }, false).reply).toBeUndefined();
    const answer: Message = {
      ...diagnostic,
      id: "s",
      text: "Your reminder is ready.",
      origin: { kind: "scheduled", visibility: "conversation" },
    };
    expect(watchReplies({}, { ...base, messages: [answer] }, false).reply?.id).toBe("s");
  });
});

describe("progress lines", () => {
  const line: Message = {
    id: "n",
    role: "assistant",
    text: "I'll check the forecast first.",
    interim: true,
  };
  it("is assistant speech, but never a reply", () => {
    expect(isProgressLine(line)).toBe(true);
    expect(isConversationReply(line)).toBe(false);
    const { interim: _, ...withoutInterim } = line;
    expect(isConversationReply(withoutInterim)).toBe(true);
  });
  it.each([
    ["an empty line", { ...line, text: "  " }],
    ["a user message", { ...line, role: "user" as const }],
    [
      "an activity message",
      { ...line, origin: { kind: "diagnostic" as const, visibility: "activity" as const } },
    ],
    ["not marked", (({ interim: _, ...rest }) => rest)(line)],
    ["marked false", { ...line, interim: false }],
  ])("is not a progress line when it is %s", (_name, message) =>
    expect(isProgressLine(message)).toBe(false),
  );
  it("is not read aloud when it arrives, and the answer after it is", () => {
    const base = { watch: { lastId: "q" }, activity: { state: "idle" as const } };
    const conversation = (messages: Message[]) => ({
      botId: "shared",
      messages,
      approvals: [],
      files: [],
      activity: base.activity,
      draft: null,
      readPosition: null,
    });
    const question: Message = { id: "q", role: "user", text: "Weather?" };
    const heard = watchReplies(base.watch, conversation([question, line]), false);
    expect(heard.reply).toBeUndefined();
    const answer: Message = { id: "a", role: "assistant", text: "Sunny." };
    expect(watchReplies(heard.watch, conversation([question, line, answer]), false).reply?.id).toBe(
      "a",
    );
  });

  it("parses cron prefixes via shared routine-runs patterns", () => {
    const cronPrompt: Message = {
      id: "m1",
      role: "user",
      text: '[Cronjob "Morning check" output — scheduled job, not the user. Review it.]\nAll clear.',
    };
    expect(messageOrigin(cronPrompt)).toEqual({
      kind: "scheduled",
      visibility: "activity",
      title: "Morning check",
    });

    const cronDelivery: Message = {
      id: "m2",
      role: "user",
      text: `${formatCronDeliveryPrefix("Morning check")}\nRain tonight.`,
    };
    expect(messageOrigin(cronDelivery)).toEqual({
      kind: "scheduled",
      visibility: "conversation",
      title: "Scheduled result",
    });
  });
});
