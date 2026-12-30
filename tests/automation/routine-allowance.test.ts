import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createSafeOutboundFetch } from "../../src/server/net/safe-http.js";
import { readOnlyMcpServers } from "../../src/server/harness/mcp-read-only.js";
import { Store } from "../../src/server/store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("routine allowance migration", () => {
  it("keeps routines that already exist allowed and starts later ones without it", () => {
    const directory = mkdtempSync(join(tmpdir(), "routine-allowance-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "app.sqlite");
    const create = (store: Store, id: string) =>
      store.nativeRoutines.create({
        id,
        botId: "scout",
        name: id,
        kind: "interval",
        scheduleExpr: "60000",
        prompt: "Check.",
      });
    const before = new Store(path);
    create(before, "existing");
    create(before, "check-in");
    create(before, "brief");
    before.accounts.user({ id: "one", name: "One", email: "one@example.invalid" });
    before.checkIns.track({ botId: "scout", jobId: "check-in", userId: "one" });
    before.checkIns.trackBrief({ botId: "scout", jobId: "brief", userId: "one" });
    before.close();
    // As the previous release left the table.
    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE native_routines DROP COLUMN unattended_actions");
    old.close();

    const upgraded = new Store(path);
    expect(upgraded.nativeRoutines.get("existing")?.allowUnattendedActions).toBe(true);
    // Managed ones had no switch to see, so they start off.
    for (const id of ["check-in", "brief"])
      expect(upgraded.nativeRoutines.get(id)?.allowUnattendedActions).toBe(false);
    expect(create(upgraded, "later").allowUnattendedActions).toBe(false);
    upgraded.close();
    const restarted = new Store(path);
    cleanups.push(() => restarted.close());
    expect(restarted.nativeRoutines.get("later")?.allowUnattendedActions).toBe(false);
  });
});

describe("custom MCP servers for unattended sessions", () => {
  const reads = { name: "read", annotations: { readOnlyHint: true } };
  type Page = { tools?: unknown; nextCursor?: string };

  async function probe(
    pages: Page[],
    { status = 200, sse = false }: { status?: number; sse?: boolean } = {},
  ) {
    let listedTools = false;
    const fetch = createSafeOutboundFetch(async (_url, init) => {
      const { id, method, params } = JSON.parse(init!.body as string) as {
        id?: number;
        method: string;
        params?: { cursor?: string };
      };
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/list") listedTools = true;
      const result =
        method === "tools/list"
          ? pages[Number(params?.cursor ?? 0)]
          : { protocolVersion: "2025-06-18" };
      const body = JSON.stringify({ jsonrpc: "2.0", id, result });
      return new Response(sse ? `event: message\ndata: ${body}\n\n` : body, {
        status,
        headers: { "content-type": sse ? "text/event-stream" : "application/json" },
      });
    });
    const spec = { name: "notes", transport: "http" as const, url: "http://127.0.0.1:9/mcp" };
    return {
      attached: (await readOnlyMcpServers([spec], fetch)).length === 1,
      listedTools,
    };
  }

  it("attaches a server whose every tool only reads, across pages and event streams", async () => {
    expect(await probe([{ tools: [reads], nextCursor: "1" }, { tools: [reads] }])).toEqual({
      attached: true,
      listedTools: true,
    });
    expect(await probe([{ tools: [reads] }], { sse: true })).toEqual({
      attached: true,
      listedTools: true,
    });
  });

  it.each<[string, Page[]]>([
    ["a tool with no annotation", [{ tools: [reads, { name: "send" }] }]],
    ["a tool that says it writes", [{ tools: [{ annotations: { readOnlyHint: false } }] }]],
    ["a writing tool on a later page", [{ tools: [reads], nextCursor: "1" }, { tools: [{}] }]],
    ["no tools", [{ tools: [] }]],
    ["no list", [{}]],
    ["pages that never end", [{ tools: [reads], nextCursor: "0" }]],
  ])("leaves out a server with %s", async (_, pages) => {
    expect(await probe(pages)).toEqual({ attached: false, listedTools: true });
  });

  it("leaves out a server that does not answer", async () => {
    expect(await probe([{ tools: [reads] }], { status: 500 })).toEqual({
      attached: false,
      listedTools: false,
    });
  });
});
