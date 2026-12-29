import type { OutboundFetch } from "../net/safe-http.js";
import {
  MCP_PROTOCOL_VERSION,
  findMcpRpcReply,
  negotiateMcpProtocolVersion,
  type McpRpcMessage,
} from "./mcp-protocol.js";

function rpcReply(body: string, contentType: string, id: number): McpRpcMessage {
  const reply = findMcpRpcReply(body, contentType, id);
  if (!reply) throw new Error("The MCP server did not answer the request.");
  if (reply.error) throw new McpRpcError();
  return reply;
}

/** The server answered, and said no. */
export class McpRpcError extends Error {
  constructor() {
    super("The MCP server refused the request.");
  }
}

export class McpHttpError extends Error {
  constructor(readonly status: number) {
    super(`The MCP server answered HTTP ${status}.`);
  }
}

/** Opens one short Streamable HTTP MCP session, for the requests WildBots itself makes. */
export async function openMcpSession(
  url: string,
  headers: Record<string, string>,
  fetch: OutboundFetch,
  {
    timeoutMs = 5_000,
    allowPrivate = true,
    signal,
  }: { timeoutMs?: number; allowPrivate?: boolean; signal?: AbortSignal } = {},
) {
  let sessionId: string | undefined;
  let protocolVersion = MCP_PROTOCOL_VERSION;
  let nextId = 1;
  const post = async (message: Record<string, unknown>, callSignal?: AbortSignal) => {
    callSignal?.throwIfAborted();
    const response = await fetch(
      url,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": protocolVersion,
          ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        timeoutMs,
        ...(callSignal ? { signal: callSignal } : {}),
      },
      {
        label: "MCP server URL",
        requireHttpsUnlessLoopback: Boolean(headers.Authorization),
        allowPrivate,
      },
    );
    if (!response.ok) throw new McpHttpError(response.status);
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    return response;
  };
  const request = async (method: string, params: unknown, callSignal?: AbortSignal) => {
    const activeSignal = callSignal ?? signal;
    activeSignal?.throwIfAborted();
    const id = nextId++;
    const response = await post({ id, method, params }, activeSignal);
    return rpcReply(await response.text(), response.headers.get("content-type") ?? "", id).result;
  };

  const initResult = await request(
    "initialize",
    {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "wildbots", version: "1.0.0" },
    },
    signal,
  );
  protocolVersion = negotiateMcpProtocolVersion(initResult);
  signal?.throwIfAborted();
  await (await post({ method: "notifications/initialized" }, signal)).text();
  return { request, protocolVersion };
}
