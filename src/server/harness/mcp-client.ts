import type { OutboundFetch } from "../net/safe-http.js";

const PROTOCOL_VERSION = "2025-06-18";

type Rpc = { id?: unknown; result?: unknown; error?: unknown };

function rpcReply(body: string, contentType: string, id: number): Rpc {
  const messages = contentType.includes("text/event-stream")
    ? body
        .split("\n")
        .filter((line) => line.startsWith("data:") && line.slice(5).trim())
        .map((line) => JSON.parse(line.slice(5)) as Rpc)
    : [JSON.parse(body) as Rpc];
  const reply = messages.find((message) => message.id === id);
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
  { timeoutMs = 5_000, allowPrivate = true }: { timeoutMs?: number; allowPrivate?: boolean } = {},
) {
  let sessionId: string | undefined;
  let nextId = 1;
  const post = async (message: Record<string, unknown>) => {
    const response = await fetch(
      url,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": PROTOCOL_VERSION,
          ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        timeoutMs,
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
  const request = async (method: string, params: unknown) => {
    const id = nextId++;
    const response = await post({ id, method, params });
    return rpcReply(await response.text(), response.headers.get("content-type") ?? "", id).result;
  };

  await request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "wildbots", version: "1.0.0" },
  });
  await (await post({ method: "notifications/initialized" })).text();
  return { request };
}
