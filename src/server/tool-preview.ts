import { isBotHandoffTool, messageOrigin } from "../shared/message-origin.js";
import { isT3ThreadLaunch } from "../shared/t3-code.js";
import type { Message, ToolCall } from "../shared/types.js";

/** A settled call's `arguments` or `result` longer than this many characters is sent as a preview. */
export const TOOL_PREVIEW_LIMIT = 512;
/** How much of a long plain-text field, or of one long string inside a JSON object, a preview keeps. */
export const TOOL_PREVIEW_CHARS = 240;
/**
 * The fields both apps' folded receipts read from a JSON result (`receipt` in src/shared/discovery.ts and
 * `ActionReceiptView` on iOS): kept first, so a folded receipt reads the same outcome and links from a preview.
 */
const OUTCOME_KEYS = ["success", "ok", "error", "exit_code", "url", "html_url", "web_url", "link"];
/** Links a receipt opens, kept whole: a cut one would open the wrong page. */
const LINK_KEYS = new Set(["url", "html_url", "web_url", "link"]);

/** A field with less room than this is left out of a JSON preview rather than cut to nothing. */
const MIN_FIELD_CHARS = 16;

const cut = (text: string, length = TOOL_PREVIEW_CHARS) =>
  text.length > length ? `${text.slice(0, length)}…` : text;

/**
 * A long field's preview. A JSON object keeps its top-level fields, outcome fields first, each long string cut and
 * each nested value written out and cut, while the limit leaves room; so it stays a JSON object that the receipts
 * read as before. Anything else keeps its first characters.
 */
export function previewText(text: string): string {
  if (text.length <= TOOL_PREVIEW_LIMIT) return text;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return cut(text);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return cut(text);
  const fields = value as Record<string, unknown>;
  const keys = [
    ...OUTCOME_KEYS.filter((key) => Object.hasOwn(fields, key)),
    ...Object.keys(fields).filter((key) => !OUTCOME_KEYS.includes(key)),
  ];
  const preview: Record<string, unknown> = {};
  let length = 2;
  for (const key of keys) {
    const outcome = OUTCOME_KEYS.includes(key);
    // An outcome's text, such as an error, takes a short cut; other fields share what the limit leaves.
    const room = outcome
      ? TOOL_PREVIEW_CHARS / 2
      : Math.min(TOOL_PREVIEW_CHARS, TOOL_PREVIEW_LIMIT - length - JSON.stringify(key).length - 8);
    if (room < MIN_FIELD_CHARS) break;
    const field = fields[key];
    const shown =
      typeof field === "string"
        ? LINK_KEYS.has(key)
          ? field
          : cut(field, room)
        : field !== null && typeof field === "object"
          ? cut(JSON.stringify(field), room)
          : field;
    preview[key] = shown;
    length += JSON.stringify(key).length + JSON.stringify(shown ?? null).length + 2;
  }
  const written = JSON.stringify(preview);
  return written.length < text.length ? written : text;
}

/**
 * Whether a client reads this call's payload for more than display: a handoff's target, a T3 Code thread's link,
 * another assistant's message. Those stay whole; a preview would break what the apps draw from them.
 */
function readsWhole(message: Message, call: ToolCall) {
  return (
    call.status === "running" ||
    messageOrigin(message)?.kind === "agent" ||
    call.name.split(",").some((part) => isBotHandoffTool(part) || isT3ThreadLaunch(part.trim()))
  );
}

/**
 * A message as a read asking for previews sends it: a settled tool call's long `arguments` and `result` cut to
 * previews and marked `compacted`, with a tool row's text, which repeats the result, cut the same way.
 * Run after redaction, which must see the whole call.
 */
export function compactToolMessage(message: Message): Message {
  const call = message.toolCall;
  if (!call || readsWhole(message, call)) return message;
  const args = call.arguments === undefined ? undefined : previewText(call.arguments);
  const result = call.result === undefined ? undefined : previewText(call.result);
  if (args === call.arguments && result === call.result) return message;
  const text =
    message.role !== "tool"
      ? message.text
      : message.text === call.result
        ? (result ?? message.text)
        : previewText(message.text);
  return {
    ...message,
    text,
    toolCall: {
      ...call,
      ...(args !== undefined && { arguments: args }),
      ...(result !== undefined && { result }),
      compacted: true,
    },
  };
}

/**
 * The running turn's calls with the settled ones previewed, for a client that asked. A call whose
 * saved row is read whole, such as one in another assistant's turn, stays whole here too.
 */
export function compactToolCalls(calls: ToolCall[], rows: readonly Message[]): ToolCall[] {
  const whole = new Set(
    rows.flatMap((row) => (row.toolCall && readsWhole(row, row.toolCall) ? [row.toolCall.id] : [])),
  );
  return calls.map((call) =>
    whole.has(call.id)
      ? call
      : compactToolMessage({ id: "", role: "assistant", text: "", toolCall: call }).toolCall!,
  );
}
