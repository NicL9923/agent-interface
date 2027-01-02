import type { NativeHarnessKind } from "../../shared/harness.js";
import type { SecretBotContext } from "../store-secrets.js";

/** Identity supplied by the MCP session, never by tool arguments. */
export type McpBotContext = Readonly<
  SecretBotContext & {
    harness?: NativeHarnessKind;
    allowedTools?: readonly string[];
    /** The application-owned chat session, when the tool is called from a chat. */
    sessionKey?: string;
    /** Set by the application when opening a session for a scheduled run. */
    scheduled?: boolean;
    /** Whether the session may fill saved logins and change things. Absent means it may not. */
    mayAct?: boolean;
    /** Whether only the assistant's owner reads what the session writes. Absent means not. */
    ownerOnly?: boolean;
  }
>;

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type McpToolResult = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export interface McpToolProvider {
  listTools(ctx: McpBotContext): readonly McpToolDefinition[];
  callTool(
    ctx: McpBotContext,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): McpToolResult | Promise<McpToolResult>;
}

/**
 * Formats a tool return value as compact MCP text content, attaching `structuredContent` when
 * `value` is a plain object (never for strings or arrays).
 */
export function jsonResult(value: unknown, options?: { isError?: boolean }): McpToolResult {
  const isPlainObject = typeof value === "object" && value !== null && !Array.isArray(value);
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isPlainObject ? { structuredContent: value as Record<string, unknown> } : {}),
    ...(options?.isError ? { isError: true } : {}),
  };
}
