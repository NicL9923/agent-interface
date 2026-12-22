import type { AttentionRequest } from "./types.js";

/*
 * How a question request reads. Harness drivers send the questions joined as the request's detail
 * and often "Question" as its title, so showing both asks everything twice. iOS mirrors this.
 */

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** The request's detail, or "" when all it does is repeat the questions shown below it. */
export function questionDetail({
  detail,
  questions,
}: Pick<AttentionRequest, "detail" | "questions">) {
  if (!questions?.length) return detail;
  const rest = questions.reduce(
    (text, question) => text.replace(flat(question.prompt), ""),
    flat(detail),
  );
  return rest.trim() ? detail : "";
}

/** One line naming what is asked: the first question, and how many follow it. */
export function questionSummary({
  title,
  questions,
}: Pick<AttentionRequest, "title" | "questions">) {
  const first = questions?.[0];
  if (!first) return title;
  return questions.length > 1 ? `${first.prompt} (and ${questions.length - 1} more)` : first.prompt;
}
