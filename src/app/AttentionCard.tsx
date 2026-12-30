import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { AttentionRequest } from "../shared/types";
import { request as apiRequest } from "../client-api";
import { Icon } from "../components/Icon";
import { QUESTION_LIMITS } from "../shared/limits";
import { questionDetail } from "../shared/questions";
import { optionLabel } from "../shared/recommended";
import {
  attentionAnchor,
  joinAnswer,
  nextUnanswered,
  optionForKey,
  toggleOption,
} from "./transcript-logic";

type Question = NonNullable<AttentionRequest["questions"]>[number];
/** One question's answer as the card holds it: chosen options, and the person's own words when they chose to write them. */
type Draft = { selected: string[]; own: boolean; text: string };
const empty: Draft = { selected: [], own: false, text: "" };
/** The text a question sends. */
export function answerText(question: Question, draft: Draft = empty) {
  if (!question.options?.length) return draft.text;
  if (question.multiple) return joinAnswer(draft.selected, draft.own ? draft.text : "");
  return draft.own ? draft.text : (draft.selected[0] ?? "");
}

export function AttentionCard({
  request,
  botId,
  report,
  onDone,
  disconnected = false,
}: {
  request: AttentionRequest;
  botId: string;
  report: (message: string) => void;
  onDone?: () => void;
  disconnected?: boolean;
}) {
  // A single-choice recommended option starts chosen so one tap or Enter sends it.
  // Multi-select questions start empty so the person picks every item deliberately.
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
    Object.fromEntries(
      (request.questions ?? []).flatMap((question) => {
        if (question.multiple || question.recommended === undefined) return [];
        const pick = question.options?.[question.recommended];
        return pick !== undefined ? [[question.id, { ...empty, selected: [pick] }]] : [];
      }),
    ),
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [settledId, setSettledId] = useState<string | null>(null);
  const busy = busyId === request.id;
  const settled = settledId === request.id;
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const activeRequestIdRef = useRef(request.id);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    activeRequestIdRef.current = request.id;
    inFlightRef.current = false;
  }, [request.id]);
  const guidance = useId();
  const questions = request.questions ?? [];
  const detail = questionDetail(request);
  const answers = Object.fromEntries(
    questions.map((question) => [question.id, answerText(question, drafts[question.id])]),
  );
  const card = useRef<HTMLElement>(null);
  // A pointer choice or a number key moves on; arrow keys stay so options can be browsed.
  const pointer = useRef(false);
  const update = (question: Question, change: (draft: Draft) => Draft) =>
    setDrafts((current) => ({ ...current, [question.id]: change(current[question.id] ?? empty) }));
  const advance = (index: number, next: Record<string, string>) => {
    const following = nextUnanswered(questions, next, index);
    // The DOM settles first, so a revealed field or the enabled Send button can take focus.
    requestAnimationFrame(() => {
      const root = card.current;
      if (!root) return;
      const target =
        following === undefined
          ? root.querySelector<HTMLElement>("button[type=submit]")
          : root.querySelector<HTMLElement>(
              `[data-question="${following}"] input:checked, [data-question="${following}"] input, [data-question="${following}"] textarea`,
            );
      target?.focus();
    });
  };
  const field = (index: number) =>
    requestAnimationFrame(() =>
      card.current
        ?.querySelector<HTMLTextAreaElement>(`[data-question="${index}"] textarea`)
        ?.focus(),
    );
  // Choosing "Write my own answer" goes to its field. A single choice moves on to the next question.
  const choose = (question: Question, index: number, option: string | null, moveOn: boolean) => {
    const draft = drafts[question.id] ?? empty;
    if (question.multiple) {
      update(question, (current) =>
        option === null
          ? { ...current, own: !current.own }
          : { ...current, selected: toggleOption(question.options!, current.selected, option) },
      );
      if (option === null && !draft.own) field(index);
      return;
    }
    update(question, (current) =>
      option === null
        ? { ...current, own: true, selected: [] }
        : { ...current, own: false, selected: [option] },
    );
    if (option === null) field(index);
    else if (moveOn) advance(index, { ...answers, [question.id]: option });
  };
  const keys = (question: Question, index: number) => (event: KeyboardEvent) => {
    pointer.current = false;
    if (event.target instanceof HTMLTextAreaElement) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const options = question.options ?? [];
    const pick = optionForKey(event.key, options.length + 1);
    if (pick === undefined) return;
    event.preventDefault();
    if (question.multiple && pick < options.length)
      card.current
        ?.querySelectorAll<HTMLInputElement>(`[data-question="${index}"] .option-card input`)
        [pick]?.focus();
    choose(question, index, (pick < options.length ? options[pick] : undefined) ?? null, true);
  };
  return (
    <article
      className="approval-card attention-card mb-6 rounded-xl border border-line border-l-4 border-l-attention bg-raised p-[22px] phone:p-4 phone:[&_button]:min-h-[44px] [&_.actions_button]:inline-flex [&_.actions_button]:items-center [&_.actions_button]:justify-center [&_.actions_button]:gap-[7px] [&_h2]:text-lg [&_small]:text-[0.6875rem] [&_small]:leading-[1.5] [&_small]:text-muted-text [&_textarea]:min-h-[3.1rem] [&_textarea]:resize-y [&_textarea]:text-base [&_textarea]:leading-[1.55] [&_textarea]:font-normal [&_textarea::placeholder]:text-muted-text [&_textarea::placeholder]:opacity-100"
      ref={card}
      {...attentionAnchor(request.kind, request.id)}
    >
      <p className="eyebrow text-[0.6875rem] tracking-[0.06em]">
        {request.kind === "clarify" ? "A question for you" : "Action required"}
      </p>
      <h2>{request.title}</h2>
      {detail && <p>{detail}</p>}
      {request.kind === "clarify" && (
        <form
          aria-busy={busy || undefined}
          onSubmit={(event) => {
            event.preventDefault();
            if (disconnected || inFlightRef.current || busy || settled) return;
            inFlightRef.current = true;
            const targetId = request.id;
            setBusyId(targetId);
            report("");
            void apiRequest("POST /bots/:id/requests/:approvalId", {
              params: { id: botId, approvalId: targetId },
              body: { answers, answerFormat: "json" },
            })
              .then(() => {
                if (!mountedRef.current || activeRequestIdRef.current !== targetId) return;
                setSettledId(targetId);
                onDone?.();
              })
              .catch((error) => {
                if (!mountedRef.current || activeRequestIdRef.current !== targetId) return;
                inFlightRef.current = false;
                report(error instanceof Error ? error.message : "Could not send your answers.");
              })
              .finally(() => {
                if (mountedRef.current && activeRequestIdRef.current === targetId)
                  setBusyId((current) => (current === targetId ? null : current));
              });
          }}
        >
          {questions.map((question, index) => {
            const draft = drafts[question.id] ?? empty;
            const options = question.options ?? [];
            // Every question carries its index, so moving on can focus a free-text one too.
            if (!options.length)
              return (
                <label
                  className="question-field my-6 grid gap-2 text-base font-semibold"
                  key={question.id}
                  data-question={index}
                >
                  {question.prompt}
                  <textarea
                    rows={2}
                    required
                    disabled={settled}
                    aria-label={question.prompt}
                    placeholder="Your answer"
                    maxLength={QUESTION_LIMITS.answer}
                    value={draft.text}
                    onChange={(event) =>
                      update(question, (current) => ({ ...current, text: event.target.value }))
                    }
                  />
                </label>
              );
            const kind = question.multiple ? "checkbox" : "radio";
            const name = `${request.id}:${question.id}`;
            return (
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Handles arrow, Enter, and digit shortcuts across the radio/checkbox group inside this fieldset.
              <fieldset
                className="question my-6 min-w-0 border-0 p-0"
                key={question.id}
                disabled={settled}
                data-question={index}
                onKeyDown={keys(question, index)}
                onPointerDown={() => {
                  pointer.current = true;
                }}
              >
                <legend className="mb-2.5 p-0 text-base font-semibold">
                  {question.prompt}
                  {question.multiple && (
                    <span className="muted mt-1 block text-sm font-normal">
                      {" "}
                      Choose any that apply.
                    </span>
                  )}
                </legend>
                <div className="option-cards grid gap-2">
                  {[...options, null].map((option, position) => {
                    const checked = option === null ? draft.own : draft.selected.includes(option);
                    return (
                      <label
                        className={`option-card relative m-0 flex min-h-12 cursor-pointer flex-row items-center gap-3 rounded-xl border px-3.5 py-2.5 text-base transition-[border-color,background-color] duration-140 ease-out hover:border-brand has-[input:focus-visible]:outline-3 has-[input:focus-visible]:outline-brand has-[input:focus-visible]:outline-offset-2 ${checked ? "checked border-brand bg-accent-soft" : "border-line bg-surface"}`}
                        key={option === null ? "__own__" : `option:${option}`}
                      >
                        <input
                          type={kind}
                          className="pointer-events-none absolute m-0 h-px w-px opacity-0"
                          name={name}
                          checked={checked}
                          onChange={() => {
                            const moveOn = pointer.current;
                            pointer.current = false;
                            choose(question, index, option, moveOn);
                          }}
                        />
                        <span
                          className={`option-mark grid h-5 w-5 flex-none place-items-center border-[1.5px] text-surface ${kind === "checkbox" ? "rounded-md" : "rounded-full"} ${checked ? "border-brand bg-brand" : "border-muted-text"}`}
                          aria-hidden="true"
                        >
                          {checked && <Icon name="check" size={14} />}
                        </span>
                        <span className="option-label min-w-0 flex-1 leading-[1.4] [overflow-wrap:anywhere]">
                          {option === null
                            ? "Write my own answer"
                            : optionLabel(question, position)}
                        </span>
                        {option !== null && position === question.recommended && (
                          <span
                            className={`option-tag flex-none rounded-full px-2 py-px text-xs font-semibold leading-[1.5] text-brand ${checked ? "bg-raised" : "bg-accent-soft"}`}
                          >
                            Recommended
                          </span>
                        )}
                        {position < 9 && (
                          <kbd
                            className="option-key hidden min-w-[22px] flex-none rounded-md border border-line px-1.5 py-px text-center font-mono text-[0.6875rem] leading-[1.6] text-message-meta fine:inline-block"
                            aria-hidden="true"
                          >
                            {position + 1}
                          </kbd>
                        )}
                      </label>
                    );
                  })}
                </div>
                {draft.own && (
                  <textarea
                    rows={2}
                    className="own-answer mt-2 w-full"
                    required
                    aria-label={`Your answer: ${question.prompt}`}
                    placeholder="Your answer"
                    maxLength={QUESTION_LIMITS.answer}
                    value={draft.text}
                    onChange={(event) =>
                      update(question, (current) => ({ ...current, text: event.target.value }))
                    }
                  />
                )}
              </fieldset>
            );
          })}
          <p
            className="question-guidance m-0 mb-2.5 text-sm font-normal text-muted-text"
            id={guidance}
            role="status"
          >
            {settled
              ? "Answers sent."
              : disconnected
                ? "Reconnect before sending. Your answers remain here."
                : questions.some((question) => !answers[question.id]?.trim())
                  ? "Answer every question to send."
                  : "Ready to send."}
          </p>
          <button
            type="submit"
            className="primary with-progress"
            aria-describedby={guidance}
            disabled={
              disconnected ||
              busy ||
              settled ||
              questions.some((question) => !answers[question.id]?.trim())
            }
          >
            {busy && <Icon name="spinner" className="spin" size={16} />}
            {busy ? "Sending answers…" : settled ? "Answers sent" : "Send answers"}
          </button>
        </form>
      )}
      {request.kind === "official" && (
        <p className="muted">
          Handle this request in the assistant's runtime interface, then return here when it is
          complete.
        </p>
      )}
    </article>
  );
}
