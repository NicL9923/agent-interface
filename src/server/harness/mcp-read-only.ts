import type { OutboundFetch } from "../net/safe-http.js";
import type { HarnessMcpServerSpec } from "./driver.js";
import { openMcpSession } from "./mcp-client.js";

/** A list longer than this is not read to the end, so the server is left out. */
const MAX_PAGES = 20;

async function listsOnlyReadTools(
  url: string,
  headers: Record<string, string>,
  fetch: OutboundFetch,
) {
  const { request } = await openMcpSession(url, headers, fetch);
  let cursor: string | undefined;
  let listed = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = (await request("tools/list", cursor ? { cursor } : {})) as {
      tools?: { annotations?: { readOnlyHint?: unknown } }[];
      nextCursor?: string;
    };
    if (!Array.isArray(result.tools)) return false;
    if (result.tools.some((tool) => tool.annotations?.readOnlyHint !== true)) return false;
    listed += result.tools.length;
    cursor = result.nextCursor;
    if (!cursor) return listed > 0;
  }
  return false;
}

/**
 * The custom servers an unattended session may have. A harness connects to them itself, so the
 * server cannot refuse one call: it attaches a server only when every tool it lists now says it
 * only reads. `readOnlyHint` is that server's own claim. Anything unclear leaves the server out.
 */
export async function readOnlyMcpServers(
  specs: readonly HarnessMcpServerSpec[],
  fetch: OutboundFetch,
): Promise<HarnessMcpServerSpec[]> {
  const readOnly = await Promise.all(
    specs.map(async (spec) =>
      spec.url ? listsOnlyReadTools(spec.url, spec.headers ?? {}, fetch).catch(() => false) : false,
    ),
  );
  return specs.filter((_, index) => readOnly[index]);
}
