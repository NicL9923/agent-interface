import { useState } from "react";
import { cn } from "../lib/utils";
import type { ToolCall } from "../shared/types";
import { receipt } from "../shared/discovery";
import { toolTitle } from "../shared/tool-name";
import { useToolCallDetails } from "../app/conversation/tool-call-details";
import { ToolCallNote } from "../app/conversation/ToolCallNote";
/**
 * A tool call's reported outcome, folded. A call the read sent as a preview (`compacted`) reads its whole result the
 * first time it opens, when `botId` and `messageId` name where it is saved.
 */
export function ActionReceipt({
  call: sent,
  botId,
  messageId,
}: {
  call: ToolCall;
  botId?: string;
  messageId?: string;
}) {
  const [open, setOpen] = useState(false);
  const details = useToolCallDetails(sent, open, botId, messageId);
  const { call } = details;
  const value = receipt(call);
  return (
    <details
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className={cn(
        "action-receipt my-2.5 rounded-xl border border-line p-3",
        value.failed && "failed border-danger",
      )}
      data-tool-call-id={call.id}
    >
      <summary title={call.name}>
        {value.label} · {toolTitle(call.name)}
      </summary>
      <p className="muted">
        Outcome reported by the tool. Review its result to confirm what changed.
      </p>
      <ToolCallNote details={details} />
      <pre
        role="region"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard-focusable (WCAG 2.1.1)
        tabIndex={0}
        aria-label={`Result from ${toolTitle(call.name)}`}
        className="max-h-[280px] overflow-auto overscroll-contain whitespace-pre-wrap [overflow-wrap:anywhere]"
      >
        {value.text}
      </pre>
      {value.links.map((url) => (
        <a key={url} className="block" href={url} target="_blank" rel="noreferrer">
          Open reported result
        </a>
      ))}
    </details>
  );
}
