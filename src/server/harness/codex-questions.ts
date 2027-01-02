import { acpRecords, acpString } from "./acp-protocol.js";
import { acpRecord } from "./json-rpc-stdio.js";
import { parseElicitationForm } from "./mcp-elicitation.js";
import type { HarnessQuestion, HarnessSessionSpec } from "./driver.js";

// "never" also suppresses MCP forms before app-server can forward them to the user.
export function codexApprovals(spec: HarnessSessionSpec) {
  if (spec.noTools) return { approvalPolicy: "never" };
  if (!spec.fullPermissions) return { approvalPolicy: "on-request" };
  return {
    approvalsReviewer: "user",
    approvalPolicy: {
      granular: {
        mcp_elicitations: true,
        request_permissions: false,
        rules: false,
        sandbox_approval: false,
        skill_approval: false,
      },
    },
  };
}

interface CodexQuestion {
  title?: string | undefined;
  prompt: string;
  questions: HarnessQuestion[];
  response(answers: Record<string, string>): unknown;
}

export function codexElicitation(params: Record<string, unknown>): CodexQuestion | undefined {
  const title = acpString(params.serverName)?.trim();
  const prompt = acpString(params.message)?.trim();
  const schema = acpRecord(params.requestedSchema);
  if (!title || !prompt || schema?.type !== "object") return;
  const form = parseElicitationForm(params);
  if (!form) return;
  return {
    title,
    prompt,
    questions: form.questions,
    response(answers) {
      if (!form.questions.some(({ id }) => Object.hasOwn(answers, id))) return { action: "cancel" };
      const content = form.buildContent(answers);
      return content && Object.keys(content).length > 0
        ? { action: "accept", content }
        : { action: "cancel" };
    },
  };
}

export function codexUserInput(params: Record<string, unknown>): CodexQuestion | undefined {
  const questions: HarnessQuestion[] = acpRecords(params.questions).flatMap((entry) => {
    const id = acpString(entry.id);
    const question = acpString(entry.question);
    if (!id || !question) return [];
    const options = acpRecords(entry.options).flatMap(({ label }) =>
      typeof label === "string" ? [label] : [],
    );
    return [
      {
        id,
        question,
        header: acpString(entry.header),
        options: options.length ? options : undefined,
      },
    ];
  });
  if (!questions.length) return;
  return {
    title: questions[0]?.header,
    prompt: questions.map(({ question }) => question).join("\n"),
    questions,
    response: (answers) => ({
      answers: Object.fromEntries(
        Object.entries(answers).map(([id, answer]) => [id, { answers: [answer] }]),
      ),
    }),
  };
}
