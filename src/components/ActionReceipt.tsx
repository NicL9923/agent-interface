import { cn } from "../lib/utils";
import type { ToolCall } from "../shared/types";
import { receipt } from "../shared/discovery";
export function ActionReceipt({ call }: { call: ToolCall }) {
  const value = receipt(call);
  return (
    <details
      className={cn(
        "action-receipt my-2.5 rounded-xl border border-line p-3",
        value.failed && "failed border-danger",
      )}
      data-tool-call-id={call.id}
    >
      <summary>
        {value.label} · {call.name}
      </summary>
      <p className="muted">
        Outcome reported by the tool. Review its result to confirm what changed.
      </p>
      <pre
        role="region"
        tabIndex={0}
        aria-label={`Result from ${call.name}`}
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
