import type { Message, MessageOrigin } from "./types";
import { agentEnvelope } from "./collaboration";

export const activityLabels: Record<MessageOrigin["kind"], string> = {
  human: "Messages",
  agent: "Bot messages",
  scheduled: "Scheduled jobs",
  subagent: "Subagents",
  process: "Background processes",
  diagnostic: "Diagnostics",
};
/** Narrow legacy envelopes are display hints only. Missing attribution alone proves nothing. */
export function messageOrigin(message: Message): MessageOrigin | undefined {
  if (message.role === "user" && message.sender)
    return { kind: "human", visibility: "conversation" };
  if (message.origin) return message.origin;
  const envelope = agentEnvelope(message);
  if (envelope)
    return { kind: "agent", visibility: "activity", name: envelope.name, handle: envelope.handle };
  if (message.role === "user") {
    const cron =
      /^\[Cronjob "([^\n]+)" output [—-] scheduled job,? not the user\. Review it, act on anything that needs action, and summarize for the chat\.\]/u.exec(
        message.text,
      );
    if (cron) return { kind: "scheduled", visibility: "activity", title: cron[1] };
    if (/^\[Cron delivery: [^\n\]]+\]/u.test(message.text))
      return { kind: "scheduled", visibility: "conversation", title: "Scheduled result" };
    if (
      /^(?:Subagent Tasks? (?:Completed|Failed|Interrupted|Incomplete):|\[IMPORTANT: (?:Background )?[Ss]ubagent|\[ASYNC (?:DELEGATION )?(?:BATCH )?COMPLETE\b|A background (?:subagent|fan-out of \d+ subagent\(s\)) you dispatched earlier has finished\.)/u.test(
        message.text,
      )
    )
      return { kind: "subagent", visibility: "activity" };
    if (
      /^(?:Background Process (?:Completed|Failed|Output|Interrupted)|\[IMPORTANT: Background process |\[Background process \S+ heartbeat #)/u.test(
        message.text,
      )
    )
      return { kind: "process", visibility: "activity" };
  }
  const names = (message.toolCall?.name || message.toolName || "")
    .split(",")
    .map((name) => name.trim());
  const kind =
    names.includes("message_bot") || names.includes("message_agent")
      ? "agent"
      : names.some((name) => /^(delegate_task|spawn_agent|subagent|task)$/.test(name))
        ? "subagent"
        : undefined;
  if (kind && (message.role === "tool" || !message.text.trim()))
    return { kind, visibility: "activity" };
  return undefined;
}
export const isActivityMessage = (message: Message) =>
  messageOrigin(message)?.visibility === "activity";
/** A progress line, which the assistant wrote before using tools. It is not an answer. */
export const isProgressLine = (message: Message) =>
  message.role === "assistant" &&
  message.interim === true &&
  !isActivityMessage(message) &&
  !!message.text.trim();
/**
 * An answer a person can read, hear, copy or be told about. A progress line is not one, so every
 * place that decides "did the assistant reply" goes through here and ignores progress lines.
 */
export const isConversationReply = (message: Message) =>
  message.role === "assistant" &&
  message.interim !== true &&
  !isActivityMessage(message) &&
  (!!message.text.trim() || !!message.files?.length);

/** Responses inherit provenance until the next user prompt, including desktop prompts. */
export function withMessageOrigins(messages: Message[], seed?: MessageOrigin): Message[] {
  return continueOrigins(messages, seed).messages;
}
/**
 * withMessageOrigins, with the provenance a message after these would inherit. Passing it as the next
 * list's seed gives what one call over both lists gives, so the messages before a live reply are read once.
 */
export function continueOrigins(
  messages: Message[],
  seed?: MessageOrigin,
): { messages: Message[]; prompt?: MessageOrigin } {
  let prompt = seed;
  const shown = messages.map((message): Message => {
    const own = messageOrigin(message);
    if (message.role === "user") prompt = own?.kind === "human" ? undefined : own;
    if (own || message.role !== "assistant" || !prompt)
      return own ? { ...message, origin: own } : message;
    const visibility: MessageOrigin["visibility"] = ["agent", "diagnostic"].includes(prompt.kind)
      ? "activity"
      : "conversation";
    return { ...message, origin: { ...prompt, visibility } };
  });
  return { messages: shown, prompt };
}
