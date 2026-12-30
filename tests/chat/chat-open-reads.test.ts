import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearResponseCache, request } from "../../src/client-api.js";
import { firstPage, firstQuery, pageQuery } from "../../src/app/conversation-page.js";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { Store } from "../../src/server/store.js";
import { localLogin } from "../helpers/server.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  clearResponseCache();
});

/** The web client's own request layer, over the real app, with a chat already saved. */
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "chat-open-"));
  const store = new Store(":memory:");
  const runtime = createHarnessRuntime({
    store,
    drivers: {},
    workspaceRoot: join(directory, "sandbox"),
    files: fileSigner(store.files.fileKeys()),
  });
  const { app } = await createApp(
    loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:" }),
    runtime,
    { background: false, store },
  );
  cleanups.push(async () => {
    // Closes the runtime and the store too.
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.accounts.user({ id: "local-one", name: "One", email: "one@example.invalid" });
  store.managedBots.upsertCredential({
    id: "cred",
    label: "Codex",
    vendor: "openai",
    kind: "subscription",
    source: "cli_login",
    ownerId: "local-one",
    allowedHarnesses: ["codex"],
  });
  store.managedBots.upsertManagedBot({
    id: "helper",
    name: "Helper",
    description: "",
    instructions: "Help.",
    harness: "codex",
    model: "model-1",
    provider: "openai",
    reasoning: "medium",
    speed: "normal",
    ownerId: "local-one",
    ownerOsUser: "",
    shared: true,
    credentialId: "cred",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
  });
  const append = (turn: number) =>
    store.transcripts.appendMessages(
      "helper",
      [
        { id: `p${turn}`, role: "user", text: `Prompt ${turn}` },
        { id: `a${turn}`, role: "assistant", text: `Reply ${turn}` },
      ],
      "local",
    );
  const session = await localLogin(app, "http://127.0.0.1:3000", "one");
  const statuses: number[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const response = await app.inject({
      url,
      headers: { ...session, ...Object.fromEntries(new Headers(init.headers)) },
    });
    statuses.push(response.statusCode);
    return new Response(response.statusCode === 304 ? null : response.body, {
      status: response.statusCode,
      headers: response.headers as Record<string, string>,
    });
  });
  return { append, statuses };
}

const params = { id: "helper" };

describe("opening a chat", () => {
  it("does not download the page twice when the second read names where the first started", async () => {
    const { append, statuses } = await setup();
    append(0);
    append(1);
    const first = await request("GET /bots/:id/conversation", { params, query: firstQuery });
    const again = () =>
      request("GET /bots/:id/conversation", {
        params,
        query: pageQuery({ start: first.messages[0]!.id }),
        sameBodyAs: firstPage("helper"),
      });

    expect(await again()).toBe(first);
    expect(statuses).toEqual([200, 304]);

    // A change before the second read is still downloaded.
    append(2);
    const changed = await again();
    expect(changed.messages.map((message) => message.id)).toContain("a2");
    expect(statuses).toEqual([200, 304, 200]);
  });
});
