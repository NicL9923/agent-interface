import { cn } from "../lib/utils";
import type { T3Thread } from "../shared/t3-code";
import { Icon } from "./Icon";

const headings: Record<T3Thread["state"], string> = {
  starting: "Starting a T3 Code thread",
  started: "T3 Code thread started",
  failed: "T3 Code thread didn't start",
};

/**
 * A T3 Code thread the assistant started, shown in the turn rather than folded into its tool calls,
 * so Open is one tap away. WildBots cannot read T3 Code, so the card says what happened at launch
 * and leaves the thread's progress to T3 Code.
 */
export function T3ThreadCard({ thread }: { thread: T3Thread }) {
  const facts = [thread.model, thread.workspace, thread.plan ? "Plan mode" : undefined].filter(
    Boolean,
  );
  return (
    <section
      className={cn(
        `t3-thread-card is-${thread.state} my-[10px] mb-[14px] max-w-[34rem] rounded-[14px] border border-line bg-raised px-[18px] py-4 phone:max-w-none phone:p-3.5`,
        thread.state === "failed" && "border-[color-mix(in_srgb,var(--danger)_45%,var(--line))]",
      )}
      aria-label={`${headings[thread.state]}: ${thread.title}`}
    >
      <p
        className={cn(
          "eyebrow t3-thread-eyebrow m-0 mb-1.5 flex items-center gap-1.5",
          thread.state === "started" && "text-brand",
        )}
      >
        <Icon
          name={
            thread.state === "starting"
              ? "spinner"
              : thread.state === "failed"
                ? "alert"
                : "terminal"
          }
          className={thread.state === "starting" ? "spin" : undefined}
          size={14}
        />
        {headings[thread.state]}
      </p>
      <h3 className="m-0 mb-1.5 text-[1.0625rem] [overflow-wrap:anywhere]">{thread.title}</h3>
      {thread.prompt && (
        <p className="t3-thread-prompt m-0 mb-2.5 line-clamp-3 text-muted-text [overflow-wrap:anywhere]">
          {thread.prompt}
        </p>
      )}
      {facts.length > 0 && (
        <ul className="t3-thread-facts m-0 mb-3 flex list-none flex-wrap gap-1.5 p-0">
          {facts.map((fact) => (
            <li
              key={fact}
              className="rounded-full border border-line px-2.5 py-0.5 text-[0.8125rem] text-muted-text"
            >
              {fact}
            </li>
          ))}
        </ul>
      )}
      {thread.error && <p className="form-error m-0 mb-2">{thread.error}</p>}
      {thread.url ? (
        <a
          className="button-link primary t3-thread-open inline-flex min-h-[40px] items-center gap-[7px] rounded-[10px] border border-brand bg-brand px-3.5 py-2.5 text-surface no-underline hover:brightness-110 phone:box-border phone:w-full phone:justify-center"
          href={thread.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open in T3 Code <Icon name="external" size={16} />
        </a>
      ) : (
        thread.state === "started" && <p className="muted m-0">Open T3 Code to find this thread.</p>
      )}
    </section>
  );
}
