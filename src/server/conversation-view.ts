import type { Message, Runtime } from "../shared/types.js";
import type { redactAgents } from "./bot-access.js";
import type { Store } from "./store.js";

export type Redaction = Awaited<ReturnType<typeof redactAgents>>;

/**
 * Messages as one person may see them: each message this app sent named by the member who sent it, and
 * other members' private assistants redacted. The conversation read and the stream's turn events both
 * show messages through this, so a turn event can never show what the read would hide.
 */
export function shownMessages(
  store: Store,
  botId: string,
  redact: Redaction,
  messages: Message[],
): Message[] {
  const senders = store.submissions.messageSenders(
    botId,
    messages.map((message) => message.id),
  );
  return messages.map((message) => {
    const sender = senders.get(message.id);
    if (!sender) return redact.message(message);
    const { origin: _origin, ...rest } = message;
    return redact.message({ ...rest, sender });
  });
}

/**
 * One message, read from a window that starts at it: finding a message in a long chat by reading its whole
 * history took 11 s and 27 MB in the longest one. A message the window does not hold, such as a progress line,
 * which has no row of its own to start at, is found in the whole history.
 */
export async function readMessage(
  runtime: Pick<Runtime, "conversation">,
  botId: string,
  messageId: string,
): Promise<Message | undefined> {
  const found = (await runtime.conversation(botId, { window: { start: messageId } })).messages.find(
    (message) => message.id === messageId,
  );
  return (
    found ??
    (await runtime.conversation(botId)).messages.find((message) => message.id === messageId)
  );
}
