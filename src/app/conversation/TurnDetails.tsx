import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import type { Bot, FileRef, Message, ToolCall } from "../../shared/types";
import { Icon } from "../../components/Icon";
import { ImageLightbox } from "../../components/ImageLightbox";
import { AgentExchange, AgentExchangeGroup, isAgentExchange } from "../../components/AgentExchange";
import { ActionReceipt } from "../../components/ActionReceipt";
import { When } from "../../components/When";
import { messageOrigin } from "../../shared/message-origin";
import { withoutBotTag } from "../../shared/event-copy";
import { toolTitle } from "../../shared/tool-name";
import { foldSummary, isHumanMessage, turnDuration, workGroups } from "../transcript-logic";
import type { useConversation } from "../use-conversation";
import { useToolCallDetails } from "./tool-call-details";
import { ToolCallNote } from "./ToolCallNote";

export function latestReasoning(messages: Message[]) {
  const start = messages.findLastIndex(isHumanMessage) + 1;
  const text =
    messages
      .slice(start)
      .findLast((message) => message.role === "assistant" && message.reasoning?.trim())
      ?.reasoning ?? "";
  return text
    .trim()
    .split("\n")
    .findLast((line) => line.trim())
    ?.trim();
}
// The sweep copy is hidden from assistive technology; see .shimmer-band for how it moves.
export function HistorySkeleton() {
  return (
    <div className="history-skeleton grid gap-[30px] pt-2" role="status">
      <span className="sr-only">Opening your conversation…</span>
      {["reply", "prompt", "reply long"].map((kind) => (
        <div
          key={kind}
          className={`skeleton-message ${kind} grid gap-2.5 [&>span]:block [&>span]:h-3 [&>span]:w-[72%] [&>span]:rounded-md [&>span]:bg-[linear-gradient(100deg,var(--rail)_30%,var(--raised)_50%,var(--rail)_70%)] [&>span]:bg-[length:300%_100%] [&>span]:motion-safe:animate-[skeleton-sweep_1.6s_ease-in-out_infinite] [&>span]:motion-reduce:animate-none [&>span:nth-child(2)]:w-[88%] [&>span:nth-child(3)]:w-[46%] ${kind === "prompt" ? "justify-items-end [&>span]:h-10 [&>span]:w-[52%] [&>span]:rounded-[18px_18px_4px_18px] [&>span+span]:hidden" : kind.includes("long") ? "[&>span:nth-child(3)]:w-[64%]" : ""}`}
          aria-hidden="true"
        >
          <span />
          <span />
          <span />
        </div>
      ))}
    </div>
  );
}
// Earlier turns load as the reader nears the top. The button serves keyboards and retries.
export function HistoryEdge({
  history,
  scroll,
  name,
  disabled,
}: {
  history: ReturnType<typeof useConversation>["history"];
  scroll: RefObject<HTMLDivElement | null>;
  name: string;
  disabled: boolean;
}) {
  const edge = useRef<HTMLDivElement>(null);
  const { earlier, loading, failed, loadEarlier } = history;
  const automatic = earlier && !loading && !failed && !disabled;
  // A new observer reports at once, so a page that still leaves the edge in view loads the next.
  useEffect(() => {
    if (
      !automatic ||
      !edge.current ||
      !scroll.current ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadEarlier();
      },
      { root: scroll.current, rootMargin: "600px 0px 0px 0px" },
    );
    observer.observe(edge.current);
    return () => observer.disconnect();
  }, [automatic, loadEarlier, scroll]);
  if (history.complete)
    return (
      <p className="history-edge history-start mb-[26px] flex justify-center text-center text-xs text-muted-text">
        This is the start of your conversation with {name}.
      </p>
    );
  if (!earlier) return null;
  return (
    <div
      className="history-edge mb-[26px] flex justify-center [&_button]:rounded-full [&_button]:px-4 [&_button]:py-2 [&_button]:text-xs [&_button]:text-muted-text"
      ref={edge}
    >
      <button
        type="button"
        className="with-progress"
        disabled={loading || disabled}
        onClick={loadEarlier}
      >
        {loading && <Icon name="spinner" className="spin" size={16} />}
        {loading
          ? "Loading earlier messages…"
          : failed
            ? "Try loading earlier messages again"
            : "Show earlier messages"}
      </button>
    </div>
  );
}

export function ExchangeMessages({
  messages,
  recipient,
  sources,
}: {
  messages: Message[];
  recipient: string;
  sources: Map<string, string>;
}) {
  return (
    <AgentExchangeGroup messages={messages} recipient={recipient}>
      {messages.map((message) => (
        <article
          className="message message-agent m-0 mb-7 max-w-full bg-transparent p-0 data-[found]:rounded-xl data-[found]:motion-safe:animate-[message-found_2.4s_ease-out] data-[found]:motion-reduce:outline-3 data-[found]:motion-reduce:outline-brand data-[found]:motion-reduce:outline-offset-4"
          key={message.id}
          data-message-id={message.id}
          data-source-message-id={sources.get(message.id)}
        >
          <AgentExchange message={message} recipient={recipient} />
          {message.files?.map((file) => (
            <FileLink key={file.id} file={file} />
          ))}
        </article>
      ))}
    </AgentExchangeGroup>
  );
}
/**
 * One row for a turn's intermediate work: "Worked for 2m 14s · 3 tool calls, 1 subagent". Open, it
 * shows the grouped accordions as before, with reasoning first.
 */

export function TurnWork({
  work,
  reasoning,
  messages,
  advanced,
  disconnected,
  recipient,
  live,
  botId,
}: {
  work: Message[];
  reasoning: string[];
  messages: Message[];
  advanced: boolean;
  disconnected: boolean;
  recipient: string;
  live: boolean;
  /** The assistant whose previewed tool calls open whole. */
  botId?: string | undefined;
}) {
  const summary = foldSummary(work, live ? undefined : turnDuration({ messages, work }), live);
  return (
    <details className="turn-work m-0 mb-4 text-[0.8125rem] text-muted-text">
      <summary className="inline-flex min-h-8 items-center gap-1.5 rounded-lg py-0.5 pr-2 pl-0 hover:text-ink focus-visible:outline-3 focus-visible:outline-brand focus-visible:outline-offset-2 coarse:min-h-[44px]">
        <span>{summary}</span>
      </summary>
      <div className="turn-work-content mt-1 ml-[3px] grid gap-0.5 border-l-2 border-line pt-0.5 pr-0 pb-1 pl-3.5">
        {reasoning.length > 0 && <Reasoning parts={reasoning} />}
        {work.length > 0 && (
          <ToolCalls
            messages={work}
            advanced={advanced}
            disconnected={disconnected}
            recipient={recipient}
            {...(botId !== undefined ? { botId } : {})}
          />
        )}
      </div>
    </details>
  );
}
/** The label for a person's message that names no sender, in a chat other members share. Matches the unresolved author in group chats (src/server/group-latest.ts). */

export const UNKNOWN_SENDER = "Household member";
/** Only its owner can see a personal assistant that is not shared, so nobody else writes in that chat. Mirrors `visible` in src/server/bot-access.ts. */
export const isPrivateAssistant = (bot: Bot) => bot.shared === false && !!bot.ownerId;
export const isReplyRow = (message: Message) =>
  message.role === "assistant" || messageOrigin(message)?.kind === "scheduled";

export function Reasoning({ parts }: { parts: string[] }) {
  const counts = new Map<string, number>();
  const keyed = parts.map((part) => {
    const seen = counts.get(part) ?? 0;
    counts.set(part, seen + 1);
    return { key: `${part.slice(0, 32)}:${seen}`, part };
  });
  return (
    <details className="tool-calls reasoning-calls m-0 text-xs text-muted-text">
      <summary className="flex min-h-9 items-center gap-2 coarse:min-h-[44px]">
        <Icon name="brain" size={16} />
        <span>Reasoning</span>
        {parts.length > 1 && (
          <span className="tool-count rounded-md bg-rail px-[7px] py-px tabular-nums">
            {parts.length}
          </span>
        )}
      </summary>
      <div className="tool-calls-content grid gap-1.5 pb-2 [&_pre]:max-h-[360px] [&_pre]:overflow-auto [&_pre]:overscroll-contain [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]">
        {keyed.map(({ key, part }) => (
          <p
            className="reasoning-part m-0 mb-1.5 rounded-[10px] bg-raised px-3.5 py-3 leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere]"
            key={key}
          >
            {part}
          </p>
        ))}
      </div>
    </details>
  );
}

export function ToolCalls({
  messages,
  advanced,
  disconnected,
  recipient,
  botId,
}: {
  messages: Message[];
  advanced: boolean;
  disconnected: boolean;
  recipient: string;
  botId?: string;
}): ReactNode {
  return workGroups(messages).map((group) => (
    <details className="tool-calls m-0 text-xs text-muted-text" key={group.label}>
      <summary className="flex min-h-9 items-center gap-2 coarse:min-h-[44px]">
        <Icon name={group.label === "Subagents" ? "robot" : "terminal"} size={16} />
        <span>{group.label}</span>
        <span className="tool-count rounded-md bg-rail px-[7px] py-px tabular-nums">
          {group.items.length}
        </span>
        {group.items.some((message) => message.toolCall?.status === "running") && (
          <span className="muted">{disconnected ? "Last seen running" : "Running"}</span>
        )}
      </summary>
      <div className="tool-calls-content grid gap-1.5 pb-2 [&_.action-receipt]:m-0 [&_.message-detail_summary]:py-1.5 [&_pre]:max-h-[360px] [&_pre]:overflow-auto [&_pre]:overscroll-contain [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]">
        {group.items.map((message) => (
          <div key={message.id}>
            {isAgentExchange(message) ? (
              <AgentExchange message={message} recipient={recipient} />
            ) : message.toolCall ? (
              advanced ? (
                <ToolCallDetail
                  call={message.toolCall}
                  disconnected={disconnected}
                  {...(botId !== undefined ? { botId } : {})}
                  messageId={message.id}
                />
              ) : (
                <ActionReceipt
                  call={message.toolCall}
                  {...(botId !== undefined ? { botId } : {})}
                  messageId={message.id}
                />
              )
            ) : (
              <details className="message-detail text-xs text-muted-text [&_p]:leading-[1.6] [&_p]:whitespace-pre-wrap [&_p]:[overflow-wrap:anywhere] [&_summary]:cursor-pointer [&_summary]:py-2">
                <summary>
                  {withoutBotTag(messageOrigin(message)?.title ?? "") ||
                    (message.toolName && toolTitle(message.toolName)) ||
                    group.label}
                  {message.createdAt && (
                    <>
                      {" "}
                      · <When value={message.createdAt} inline />
                    </>
                  )}
                </summary>
                {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keeps this scrollable output region keyboard-scrollable (WCAG 2.1.1). */}
                <pre role="region" tabIndex={0} aria-label="Activity output">
                  {message.text || "No result was returned."}
                </pre>
              </details>
            )}
            {message.files?.map((file) => (
              <FileLink key={file.id} file={file} />
            ))}
          </div>
        ))}
      </div>
    </details>
  ));
}

/**
 * One tool call, folded. A call the read sent as a preview (`compacted`) reads its whole arguments and result the
 * first time it opens, when `botId` and `messageId` name where it is saved.
 */
export function ToolCallDetail({
  call: sent,
  disconnected,
  botId,
  messageId,
}: {
  call: ToolCall;
  disconnected?: boolean;
  botId?: string;
  messageId?: string;
}) {
  const [open, setOpen] = useState(false);
  const details = useToolCallDetails(sent, open, botId, messageId);
  const { call } = details;
  return (
    <details
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="message-detail tool-call-detail rounded-xl border border-line bg-raised px-3.5 py-[3px] text-xs text-ink [&_dd]:m-0 [&_dd]:min-w-0 [&_dd]:[overflow-wrap:anywhere] [&_dl]:mt-2 [&_dl]:mb-4 [&_dl]:text-[0.6875rem] [&_dl>div]:my-1.5 [&_dl>div]:flex [&_dl>div]:gap-3 [&_dt]:w-[50px] [&_dt]:shrink-0 [&_dt]:text-muted-text [&_h3]:mt-4 [&_h3]:mb-2 [&_h3]:text-[0.6875rem] [&_h3]:tracking-normal [&_p]:leading-[1.6] [&_p]:whitespace-pre-wrap [&_p]:[overflow-wrap:anywhere] [&_pre]:max-h-[360px] [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:bg-rail [&_pre]:p-3 [&_pre]:text-xs [&_pre]:leading-[1.6] [&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere] [&_summary]:flex [&_summary]:cursor-pointer [&_summary]:list-none [&_summary]:items-center [&_summary]:justify-between [&_summary]:gap-3 [&_summary]:py-2 [&_summary]:text-xs [&_summary]:before:text-lg [&_summary]:before:text-muted-text [&_summary]:before:transition-transform [&_summary]:before:duration-160 [&_summary]:before:content-['›'] [&[open]_summary]:before:rotate-90 [&_summary>span:first-child]:flex-1 [&_summary>span:first-child]:font-mono [&_summary>span:first-child]:[overflow-wrap:anywhere]"
      data-tool-call-id={call.id}
    >
      <summary>
        <span title={call.name}>{toolTitle(call.name)}</span>
        <span
          className={`tool-call-status tool-call-${call.status} shrink-0 text-[0.625rem] ${call.status === "running" ? "text-brand" : call.status === "failed" ? "text-danger" : "text-muted-text"}`}
        >
          {call.status === "running"
            ? disconnected
              ? "Last seen running"
              : "Running"
            : call.status === "failed"
              ? "Failed"
              : "Completed"}
        </span>
      </summary>
      <dl>
        <div>
          <dt>Call</dt>
          <dd>
            <code>{call.id}</code>
          </dd>
        </div>
        {call.startedAt && (
          <div>
            <dt>Started</dt>
            <dd>
              <When value={call.startedAt} />
            </dd>
          </div>
        )}
        {call.completedAt && (
          <div>
            <dt>Finished</dt>
            <dd>
              <When value={call.completedAt} />
            </dd>
          </div>
        )}
      </dl>
      <ToolCallNote details={details} />
      {call.arguments !== undefined && (
        <>
          <h3>Arguments</h3>
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keeps this scrollable arguments region keyboard-scrollable (WCAG 2.1.1). */}
          <pre role="region" tabIndex={0} aria-label={`Arguments for ${toolTitle(call.name)}`}>
            {call.arguments}
          </pre>
        </>
      )}
      {call.result !== undefined && (
        <>
          <h3>Result</h3>
          {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keeps this scrollable result region keyboard-scrollable (WCAG 2.1.1). */}
          <pre role="region" tabIndex={0} aria-label={`Result from ${toolTitle(call.name)}`}>
            {call.result}
          </pre>
        </>
      )}
      {call.error && (
        <>
          <h3 className="danger">Error</h3>
          <pre
            className="danger"
            role="region"
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keeps this scrollable error region keyboard-scrollable (WCAG 2.1.1).
            tabIndex={0}
            aria-label={`Error from ${toolTitle(call.name)}`}
          >
            {call.error}
          </pre>
        </>
      )}
      {call.status === "running" && call.result === undefined && (
        <p>
          {disconnected
            ? "The current tool status will be checked when WildBots reconnects."
            : "Waiting for the tool result."}
        </p>
      )}
    </details>
  );
}

export function FileLink({ file }: { file: FileRef }) {
  const [shape, setShape] = useState<{ width: number; height: number }>();
  const [failed, setFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const href = file.url || `/api/files/${encodeURIComponent(file.id)}`;
  const image = file.mime.startsWith("image/");
  const ratio = shape ? shape.width / shape.height : undefined;
  return (
    <>
      <a
        className={`file-link mt-3 block max-w-[450px] overflow-hidden rounded-xl border border-line text-xs no-underline${image ? " file-image w-[min(100%,max(160px,calc(400px*var(--file-ratio,4/3))))]" : ""}`}
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-haspopup={image ? "dialog" : undefined}
        style={ratio ? ({ "--file-ratio": ratio } as CSSProperties) : undefined}
        onClick={
          image
            ? (event) => {
                if (
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey &&
                  event.button === 0
                ) {
                  event.preventDefault();
                  setLightboxOpen(true);
                }
              }
            : undefined
        }
      >
        {image && (
          <span
            className="file-frame relative block aspect-[4/3] max-h-[400px] w-full bg-raised [&_img]:absolute [&_img]:inset-0 [&_img]:h-full [&_img]:w-full [&_img]:object-contain"
            style={shape && { aspectRatio: `${shape.width} / ${shape.height}` }}
          >
            {failed ? (
              <span className="file-failed absolute inset-0 flex flex-col items-center justify-center gap-2 p-3 text-center text-[0.8125rem] text-muted-text">
                <Icon name="file" size={20} />
                Couldn't load this image
              </span>
            ) : (
              <img
                src={href}
                alt={file.name}
                loading="lazy"
                decoding="async"
                onError={() => setFailed(true)}
                onLoad={(event) => {
                  const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                  if (width > 0 && height > 0) setShape({ width, height });
                }}
              />
            )}
          </span>
        )}
        <span className="file-name flex items-center gap-2 p-3 [overflow-wrap:anywhere]">
          <Icon name={image ? "image" : "file"} size={16} /> {file.name}
        </span>
      </a>
      {image && (
        <ImageLightbox
          src={href}
          alt={file.name}
          fileName={file.name}
          open={lightboxOpen}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>
  );
}
