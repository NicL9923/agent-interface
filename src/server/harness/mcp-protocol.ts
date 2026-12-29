export const MCP_PROTOCOL_VERSION = "2025-06-18";

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export type McpRpcMessage = {
  jsonrpc?: unknown;
  id?: unknown;
  result?: unknown;
  error?: unknown;
};

/** Validates and returns the protocol version negotiated by an MCP initialize result. */
export function negotiateMcpProtocolVersion(result: unknown): string {
  const version = (result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  if (
    typeof version !== "string" ||
    !(SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version)
  ) {
    throw new Error(
      `Unsupported MCP protocol version${typeof version === "string" ? `: ${version}` : "."}`,
    );
  }
  return version;
}

/**
 * Decodes either a JSON response or a `text/event-stream` response following WHATWG SSE
 * event-boundary rules: multi-line `data:` fields within an event are joined with `\n`.
 */
export function decodeMcpMessages(body: string, contentType: string): McpRpcMessage[] {
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    return [JSON.parse(body) as McpRpcMessage];
  }
  const messages: McpRpcMessage[] = [];
  let dataLines: string[] = [];
  const flush = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join("\n");
    dataLines = [];
    if (!payload.trim()) return;
    messages.push(JSON.parse(payload) as McpRpcMessage);
  };
  for (const line of body.split(/\r\n|\n|\r/)) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") continue;
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
  }
  flush();
  return messages;
}

/** Finds the JSON-RPC reply matching `id` inside a JSON or SSE MCP response. */
export function findMcpRpcReply(
  body: string,
  contentType: string,
  id: number,
): McpRpcMessage | undefined {
  return decodeMcpMessages(body, contentType).find((message) => message.id === id);
}

/**
 * Standalone TypeScript source for the generated Pi MCP bridge extension, kept in sync with
 * `decodeMcpMessages` and `SUPPORTED_MCP_PROTOCOL_VERSIONS` without bundler `toString()` hazards.
 */
export const MCP_BRIDGE_PROTOCOL_SOURCE = `
const SUPPORTED_MCP_VERSIONS: readonly string[] = ${JSON.stringify(SUPPORTED_MCP_PROTOCOL_VERSIONS)};
const PROTOCOL = ${JSON.stringify(MCP_PROTOCOL_VERSION)};
function negotiateMcpVersion(result: unknown): string {
  const version = (result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  if (typeof version !== "string" || !SUPPORTED_MCP_VERSIONS.includes(version)) {
    throw new Error("Unsupported MCP protocol version" + (typeof version === "string" ? ": " + version : "."));
  }
  return version;
}
function decodeMcpEvents(body: string, contentType: string): Rpc[] {
  if (!String(contentType || "").toLowerCase().includes("text/event-stream")) {
    return [JSON.parse(body) as Rpc];
  }
  const messages: Rpc[] = [];
  let dataLines: string[] = [];
  const flush = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join("\\n");
    dataLines = [];
    if (!payload.trim()) return;
    messages.push(JSON.parse(payload) as Rpc);
  };
  for (const line of body.split(/\\r\\n|\\n|\\r/)) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") continue;
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLines.push(value);
  }
  flush();
  return messages;
}
function parseSseOrJson(body: string, contentType: string, id?: number): Rpc {
  const messages = decodeMcpEvents(body, contentType);
  if (id !== undefined) {
    const matched = messages.find((parsed) => parsed && parsed.id === id);
    if (!matched) throw new Error("MCP response did not match request id " + id + ".");
    return matched;
  }
  const first = messages.find(
    (parsed) => parsed && (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined),
  );
  if (!first) throw new Error("MCP SSE response had no JSON-RPC payload.");
  return first;
}
`;
