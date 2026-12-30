import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileRef } from "../../src/shared/types.js";
import { createApp } from "../../src/server/app.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { loadConfig } from "../../src/server/config.js";
import { fileSigner } from "../../src/server/file-signer.js";
import { Store } from "../../src/server/store.js";
import { localLogin } from "../helpers/server.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const file = (id: string): FileRef => ({
  id,
  name: `${id}.txt`,
  mime: "text/plain",
  url: `/api/files/${id}`,
});

/** The real app over the runtime that keeps its own history, with a long chat already saved. */
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "file-counts-"));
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
    shared: true,
    credentialId: "cred",
    ownerOsUser: "",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
  });
  const append = (turn: number, files: FileRef[] = [], reply = `Reply ${turn}`) =>
    store.transcripts.appendMessages(
      "helper",
      [
        { id: `p${turn}`, role: "user", text: `Prompt ${turn}` },
        { id: `a${turn}`, role: "assistant", text: reply, ...(files.length ? { files } : {}) },
      ],
      "local",
    );
  const reader = async (member: "one" | "two") => {
    const headers = await localLogin(app, "http://127.0.0.1:3000", member);
    return async (query = "?turns=2") => {
      const response = await app.inject({ url: `/api/bots/helper/conversation${query}`, headers });
      expect(response.statusCode).toBe(200);
      return response.json<{ files: FileRef[]; earlier: number; earlierFiles: number }>();
    };
  };
  return { store, app, append, reader };
}

describe("earlier files of a windowed read", () => {
  it("counts them without reading the earlier messages again, until a file changes", async () => {
    const { store, append, reader } = await setup();
    append(0, [file("f0")]);
    append(1, [file("f1")]);
    append(2);
    append(3, [file("f3")]);
    const read = await reader("one");
    const loads = vi.spyOn(store.transcripts, "listFilesBeforeSeq");

    expect(await read()).toMatchObject({ earlier: 4, earlierFiles: 2 });
    expect(await read()).toMatchObject({ earlier: 4, earlierFiles: 2 });
    // A new turn moves the window, and the saved answer still covers it.
    append(4);
    expect(await read()).toMatchObject({ earlier: 6, earlierFiles: 2 });
    expect(loads).toHaveBeenCalledTimes(1);

    // A file added to an earlier message, and one taken away.
    append(2, [file("f2")]);
    expect(await read()).toMatchObject({ earlierFiles: 3 });
    store.transcripts.deleteMessage("helper", "a0");
    expect(await read()).toMatchObject({ earlier: 5, earlierFiles: 2 });
    expect(loads).toHaveBeenCalledTimes(3);
  });

  it("leaves out another member's private assistant for them, also once it turns private", async () => {
    const { store, append, reader } = await setup();
    store.presentations.savePresentation("secret", { shared: true, ownerId: "local-one" });
    store.presentations.rememberNames([{ id: "secret", name: "Penny" }]);
    append(0, [file("f0")]);
    // A relayed message that carries a file: hidden from anyone who may not see the sender.
    store.transcripts.appendMessages(
      "helper",
      [
        {
          id: "relay",
          role: "user",
          text: "Message from Penny (@secret): see this",
          files: [file("s")],
        },
      ],
      "local",
    );
    append(1);
    append(2);
    const owner = await reader("one");
    const other = await reader("two");
    expect((await other()).earlierFiles).toBe(2);
    expect((await owner()).earlierFiles).toBe(2);

    store.presentations.savePresentation("secret", { shared: false, ownerId: "local-one" });

    expect((await other()).earlierFiles).toBe(1);
    expect((await owner()).earlierFiles).toBe(2);
    expect((await other()).earlierFiles).toBe(1);
  });
});
