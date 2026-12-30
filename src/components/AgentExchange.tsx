import type { Bot, Message } from "../shared/types";
import { exchangePartner } from "../shared/main-assistant";
import { Button } from "./ui/button";
import { createContext, useContext, type ReactNode } from "react";
import { agentEnvelope } from "../shared/collaboration";
import { handoffTarget, isBotHandoffTool, messageOrigin } from "../shared/message-origin";
import { Avatar } from "./Avatar";
import { When } from "./When";
import { Icon } from "./Icon";

export function isAgentExchange(message: Message) {
  return messageOrigin(message)?.kind === "agent";
}
const isHandoffCall = (message: Message) =>
  !!message.toolCall && isBotHandoffTool(message.toolCall.name);
const withoutToolCall = (message: Message): Message => {
  const { toolCall: _, ...rest } = message;
  return rest;
};
/** An assistant can narrate a handoff and make its tool call in the same saved row. Keep both. */
export function exchangeMessage(message: Message): Message | undefined {
  const narration =
    message.role === "assistant" && (!!message.text.trim() || !!message.files?.length);
  const handoff = isHandoffCall(message);
  if (isAgentExchange(message) && !handoff) {
    if (message.toolCall && !narration) return undefined;
    return message.toolCall ? withoutToolCall(message) : message;
  }
  if (isAgentExchange(message) && !narration) return message;
  if (!handoff) return undefined;
  const { files: _, ...rest } = message;
  return {
    ...rest,
    id: `agent-call:${message.id}`,
    role: "tool",
    text: "",
    origin: { kind: "agent", visibility: "activity" },
  };
}
/** Provenance can also mark an assistant's ordinary tool calls as agent activity. Keep those in work. */
export function exchangeWork(message: Message): Message | undefined {
  if (isAgentExchange(message) && message.toolCall && !isHandoffCall(message)) {
    const { origin: _origin, files: _files, ...rest } = message;
    return { ...rest, role: "tool", text: "" };
  }
  return exchangeMessage(message) ? undefined : message;
}
/** One saved row can contain a reply and a handoff, or a reply and an ordinary tool call. */
export function exchangeDisplay(message: Message): Message[] {
  const exchange = exchangeMessage(message);
  if (exchange && exchange.id !== message.id) return [withoutToolCall(message), exchange];
  if (isAgentExchange(message) && message.toolCall && !isHandoffCall(message)) {
    const work = { ...exchangeWork(message)!, id: `agent-tool:${message.id}` };
    return exchange ? [exchange, work] : [work];
  }
  return [exchange ?? message];
}
/** Opens another assistant's chat from a transcript; App.tsx listens. */
export const OPEN_CHAT_EVENT = "wildbots:open-chat";
export type OpenChatDetail = {
  botId: string;
  snippet?: string;
  createdAt?: string;
};
/** Finds the best matching loaded exchange message for a deep-link hint. */
export function findExchangeMatch(
  messages: readonly Message[],
  hint: { snippet?: string; createdAt?: string },
): Message | undefined {
  const needle = hint.snippet?.replace(/\s+/g, " ").trim().toLocaleLowerCase().slice(0, 80) ?? "";
  const hintTime = hint.createdAt ? Date.parse(hint.createdAt) : NaN;
  const closest = (candidates: Message[]) => {
    if (candidates.length <= 1 || !Number.isFinite(hintTime)) return candidates[0];
    return [...candidates].sort((a, b) => {
      const da = a.createdAt ? Math.abs(Date.parse(a.createdAt) - hintTime) : Infinity;
      const db = b.createdAt ? Math.abs(Date.parse(b.createdAt) - hintTime) : Infinity;
      return da - db;
    })[0];
  };
  if (needle.length >= 4) {
    const matches = messages.filter((message) => {
      const envelopeText = agentEnvelope(message)?.text ?? "";
      const hay = `${envelopeText}\n${message.text}\n${message.toolCall?.arguments ?? ""}`
        .replace(/\s+/g, " ")
        .toLocaleLowerCase();
      return hay.includes(needle);
    });
    if (matches.length) {
      const exchanges = matches.filter(isAgentExchange);
      return closest(exchanges.length ? exchanges : matches);
    }
  }
  if (Number.isFinite(hintTime)) {
    const nearby = messages.filter((message) => {
      if (!isAgentExchange(message) || !message.createdAt) return false;
      const time = Date.parse(message.createdAt);
      return Number.isFinite(time) && Math.abs(time - hintTime) <= 60_000;
    });
    if (nearby.length) return closest(nearby);
  }
  return undefined;
}
/** This person's assistants and the open chat, so a handoff deep in a turn's fold can offer the other chat. */
export const ExchangeBots = createContext<{ bots: Bot[]; currentBotId: string }>({
  bots: [],
  currentBotId: "",
});
function exchange(message: Message, recipient: string, bots: Bot[], currentBotId: string) {
  const envelope = agentEnvelope(message);
  const origin = messageOrigin(message);
  const incoming =
    envelope ||
    (message.role === "user" && origin?.name ? { name: origin.name, text: message.text } : null);
  let target = origin?.name || "another assistant",
    body = "";
  if (!incoming) {
    const namedTarget = handoffTarget(message.toolCall?.arguments);
    if (namedTarget) target = namedTarget;
    try {
      const args: unknown = JSON.parse(message.toolCall?.arguments || "{}");
      if (args && typeof args === "object" && "message" in args && typeof args.message === "string")
        body = args.message;
    } catch {
      /* Keep the native result available. */
    }
  }
  // A reply inherits the sender's origin, but travels back to that sender. Prefer a stable handle
  // over a display name when the server supplies one. Resolve only against this person's roster.
  const partner = exchangePartner(
    message,
    incoming
      ? origin?.handle || envelope?.handle || incoming.name
      : !message.toolCall
        ? origin?.handle || origin?.name
        : undefined,
    bots,
    currentBotId,
  );
  const current = bots.find((bot) => bot.id === currentBotId);
  const other = { bot: partner, name: partner?.name ?? incoming?.name ?? target };
  const here = { bot: current, name: recipient };
  return {
    incoming,
    body,
    partner,
    sender: incoming ? other : here,
    receiver: incoming ? here : other,
  };
}
type Participant = { bot?: Bot | undefined; name: string };
function ExchangeRoute({ sender, receiver }: { sender: Participant; receiver: Participant }) {
  const face = (person: Participant) =>
    person.bot ? (
      <span aria-hidden="true">
        <Avatar
          avatar={person.bot.avatar}
          botId={person.bot.id}
          name={person.name}
          size={28}
          reducedMotion
        />
      </span>
    ) : (
      <span
        className="agent-exchange-unknown inline-grid h-7 w-7 flex-none place-items-center rounded-full border border-line text-muted-text"
        aria-hidden="true"
      >
        <Icon name="robot" size={18} />
      </span>
    );
  return (
    <span
      className="agent-exchange-route inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0 [overflow-wrap:anywhere] [&_.avatar-wrap]:flex-none [&_strong]:min-w-0"
      role="group"
      aria-label={`${sender.name} to ${receiver.name}`}
    >
      <span className="agent-exchange-person inline-flex min-w-0 max-w-full items-center gap-1.5 [&>[aria-hidden]]:inline-flex [&>[aria-hidden]]:flex-none [&>[aria-hidden]]:justify-center">
        {face(sender)}
        <strong>{sender.name}</strong>
      </span>
      <span aria-hidden="true"> → </span>
      <span className="agent-exchange-person inline-flex min-w-0 max-w-full items-center gap-1.5 [&>[aria-hidden]]:inline-flex [&>[aria-hidden]]:flex-none [&>[aria-hidden]]:justify-center">
        {face(receiver)}
        <strong>{receiver.name}</strong>
      </span>
    </span>
  );
}
/** Contiguous runs only. An intervening tool, human message or reply always breaks a run. */
export function exchangeRuns(messages: Message[]): Message[][] {
  const runs: Message[][] = [];
  const shown = messages.flatMap(exchangeDisplay);
  for (const message of shown) {
    const last = runs.at(-1);
    const first = last?.[0];
    if (last && first && isAgentExchange(message) && isAgentExchange(first)) last.push(message);
    else runs.push([message]);
  }
  return runs;
}
/** One exchange stays readable; consecutive exchanges share a closed disclosure. */
export function AgentExchangeGroup({
  messages,
  recipient,
  children,
}: {
  messages: Message[];
  recipient: string;
  children: ReactNode;
}) {
  const { bots, currentBotId } = useContext(ExchangeBots);
  if (messages.length < 2) return children;
  const routes = messages.map((message) => exchange(message, recipient, bots, currentBotId));
  const seen = new Set<string>();
  const unique: { key: string; route: (typeof routes)[number] }[] = [];
  for (const route of routes) {
    const key = JSON.stringify([
      route.sender.bot?.id ?? route.sender.name,
      route.receiver.bot?.id ?? route.receiver.name,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ key, route });
  }
  const failed = messages.filter((message) => message.toolCall?.status === "failed").length;
  const sending = messages.some((message) => message.toolCall?.status === "running");
  return (
    <details className="agent-exchange-group min-w-0 rounded-xl border border-line px-3 py-1 [.conversation-turn>&]:mb-7">
      <summary className="min-h-[44px] cursor-pointer py-2 text-[0.8125rem] [overflow-wrap:anywhere] focus-visible:rounded focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-[3px] [&>.danger]:ms-2 [&>.muted]:ms-2">
        <span className="agent-exchange-routes inline-flex flex-col gap-2 align-middle">
          {unique.map(({ key, route }) => (
            <ExchangeRoute key={key} {...route} />
          ))}
        </span>
        <span className="agent-exchange-count ms-2 inline-block text-muted-text">
          {messages.length} bot messages
        </span>
        {failed > 0 && <span className="danger">{failed} failed</span>}
        {sending && <span className="muted">Sending…</span>}
      </summary>
      <div className="agent-exchange-messages flex flex-col gap-3 py-2 [&>.message]:m-0">
        {children}
      </div>
    </details>
  );
}
export function AgentExchange({ message, recipient }: { message: Message; recipient: string }) {
  const { bots, currentBotId } = useContext(ExchangeBots);
  const { incoming, body, partner, sender, receiver } = exchange(
    message,
    recipient,
    bots,
    currentBotId,
  );
  const snippet = (incoming?.text ?? body ?? message.text ?? "").trim().slice(0, 120);
  const open = partner && (
    <Button
      className="agent-exchange-open min-h-9"
      onClick={() =>
        window.dispatchEvent(
          new CustomEvent<OpenChatDetail>(OPEN_CHAT_EVENT, {
            detail: {
              botId: partner.id,
              ...(snippet ? { snippet } : {}),
              ...(message.createdAt ? { createdAt: message.createdAt } : {}),
            },
          }),
        )
      }
    >
      Open {partner.name}'s chat
    </Button>
  );
  return (
    <div className="agent-exchange min-w-0 rounded-r-xl border-s-2 border-s-line bg-surface px-4 py-3 [&_pre]:whitespace-pre-wrap [&_pre]:text-[0.8rem] [&_pre]:[overflow-wrap:anywhere]">
      <div className="agent-exchange-label mb-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-[0.8125rem]">
        <ExchangeRoute sender={sender} receiver={receiver} />
        <span className="muted">Bot message</span>
      </div>
      {incoming || !message.toolCall ? (
        <div className="message-text">{incoming?.text ?? message.text}</div>
      ) : (
        <>
          {body && <p className="message-text">{body}</p>}
          <details>
            <summary>
              {message.toolCall.status === "running"
                ? "Sending message…"
                : message.toolCall.status === "failed"
                  ? "Delivery failed"
                  : "View handoff and response"}
            </summary>
            <pre>
              {message.toolCall?.error ||
                message.toolCall?.result ||
                message.text ||
                "Waiting for delivery confirmation."}
            </pre>
          </details>
        </>
      )}
      <div className="agent-exchange-footer mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-text empty:hidden">
        {open}
        {message.createdAt && <When value={message.createdAt} />}
      </div>
    </div>
  );
}
