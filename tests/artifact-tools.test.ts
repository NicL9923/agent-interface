import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { extractDeliverables } from "../src/server/deliverables.js";
import { fileKeys, fileSigner } from "../src/server/file-signer.js";
import {
  isModelImageMime,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessEvent,
  type HarnessMcpServerSpec,
  type HarnessSession,
  type HarnessSessionSpec,
  type HarnessTurnInput,
} from "../src/server/harness/driver.js";
import { inlineUiShell } from "../src/server/inline-ui.js";
import { createArtifactMcpTools, inferArtifactMime } from "../src/server/mcp/artifact-tools.js";
import { createWildbotsMcpServer, type McpBotContext } from "../src/server/mcp/wildbots-mcp.js";
import { composeServerRuntime } from "../src/server/native-harness.js";
import { Store } from "../src/server/store.js";
import {
  artifactLanguage,
  AUDIO_MIME_TYPES,
  conversationArtifacts,
  fileKind,
  isMarkdownArtifact,
  replyArtifacts,
  SAFE_INLINE_MIME_TYPES,
} from "../src/shared/artifacts.js";
import { inlineViewsFromText, MAX_INLINE_UI } from "../src/shared/inline-ui.js";
import { replyCardsFromText } from "../src/shared/reply-cards.js";
import type { Conversation, FileRef, Message } from "../src/shared/types.js";
import { VOICE_MIMES } from "../src/shared/voice.js";
import { botFixture, capabilitiesFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, localLogin, signIn } from "./helpers/server.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function mcpRpc(
  spec: HarnessMcpServerSpec,
  method: string,
  params?: Record<string, unknown>,
  id: string | number = 1,
) {
  const response = await fetch(spec.url!, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...spec.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    result?: {
      content?: { type: string; text?: string }[];
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    error?: { code: number; message: string };
  };
}

let nextRpcId = 1;
const initializedSpecs = new WeakSet<HarnessMcpServerSpec>();

async function callMcpTool(
  spec: HarnessMcpServerSpec,
  name: string,
  args: Record<string, unknown>,
) {
  if (!initializedSpecs.has(spec)) {
    initializedSpecs.add(spec);
    await mcpRpc(
      spec,
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
      nextRpcId++,
    );
  }
  return mcpRpc(spec, "tools/call", { name, arguments: args }, nextRpcId++);
}

class InteractiveSession implements HarnessSession {
  private listener?: (event: HarnessEvent) => void;
  readonly providerSessionId = `provider-${randomUUID()}`;
  readonly turns: HarnessTurnInput[] = [];

  constructor(readonly id: string) {}
  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }
  async startTurn(input: HarnessTurnInput) {
    this.turns.push(input);
    this.listener?.({ type: "turn.started", turnId: input.turnId });
  }
  emit(event: HarnessEvent) {
    this.listener?.(event);
  }
  async answerQuestion(): Promise<never> {
    throw new Error("Unexpected answerQuestion.");
  }
  async interrupt(): Promise<never> {
    throw new Error("Unexpected interrupt.");
  }
  async close() {}
}

class InteractiveDriver implements HarnessDriver {
  readonly displayName = "Test Driver";
  readonly capabilities = {
    nativeSteering: false,
    resumable: true,
    supportsMcp: true,
    supportsImages: true,
    supportsReasoning: false,
    supportsSpeed: false,
  };
  readonly opened: { spec: HarnessSessionSpec; session: InteractiveSession }[] = [];
  onTurnStart?: (entry: {
    spec: HarnessSessionSpec;
    session: InteractiveSession;
    input: HarnessTurnInput;
  }) => void | Promise<void>;

  constructor(readonly id: HarnessDriverId = "claude-code") {}
  async probe() {
    return { available: true, version: "1.0.0" };
  }
  async listModels() {
    return [];
  }
  async openSession(spec: HarnessSessionSpec) {
    const session = new InteractiveSession(spec.sessionKey);
    const snapshot = JSON.parse(JSON.stringify(spec)) as HarnessSessionSpec;
    const originalStart = session.startTurn.bind(session);
    session.startTurn = async (input) => {
      await originalStart(input);
      await this.onTurnStart?.({ spec: snapshot, session, input });
    };
    this.opened.push({ spec: snapshot, session });
    return session;
  }
}

async function until(check: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("file_share MCP tool", () => {
  async function setupTool(options?: {
    maxBytes?: number;
    beforeOpen?: (resolvedPath: string) => void | Promise<void>;
  }) {
    const root = await tempDir("artifact-mcp-");
    const workspace = join(root, "workspaces", "helper");
    const artifactsDir = join(root, "artifacts");
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.accounts.user({ id: "owner-1", email: "owner@example.test", name: "Owner" });
    store.managedBots.upsertCredential({
      id: "cred-helper",
      label: "Helper Key",
      kind: "api_key",
      vendor: "anthropic",
      envVar: "TEST_ANTHROPIC_KEY",
      allowedHarnesses: ["claude-code"],
    });
    store.managedBots.upsertManagedBot({
      id: "helper",
      name: "Helper",
      description: "",
      instructions: "",
      harness: "claude-code",
      model: "test-model",
      provider: "anthropic",
      reasoning: "",
      speed: "",
      credentialId: "cred-helper",
      ownerId: "owner-1",
      ownerOsUser: "",
      shared: false,
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: ["wildbots"],
      createdAt: 1,
      updatedAt: 1,
    });
    const secretValue = "super-secret-api-key-987654321";
    store.secrets.setSecret({ kind: "bot", id: "helper" }, "API_KEY", secretValue, "owner-1");

    const files = fileSigner(fileKeys({ id: "k1", secret: "test-signing-secret-1234567890" }));
    const created: { context: McpBotContext; file: FileRef }[] = [];
    const provider = createArtifactMcpTools({
      outputDir: artifactsDir,
      files,
      resolveWorkspaceDir: () => workspace,
      redactForBot: (botId, text) => store.secrets.redactForBot(botId, text),
      onArtifactCreated: (event) => created.push(event),
      ...(options?.beforeOpen ? { beforeOpen: options.beforeOpen } : {}),
      ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    });
    const mcp = await createWildbotsMcpServer({
      store,
      secrets: store.secrets,
      turnRunning: () => true,
      extraToolProviders: [provider],
    });
    cleanups.push(() => mcp.close());
    const session = mcp.createSessionSpec({
      botId: "helper",
      ownerId: "owner-1",
      shared: false,
      sessionKey: "sess-1",
    });
    return { root, workspace, artifactsDir, files, created, spec: session.spec, secretValue };
  }

  it("stages inline text content with inferred MIME, 0600 permissions, and secret redaction", async () => {
    const { artifactsDir, files, created, spec, secretValue } = await setupTool();
    const response = await callMcpTool(spec, "file_share", {
      name: "report.md",
      content: `# Report\nKey: ${secretValue}\n`,
    });
    expect(response.result?.isError).toBeUndefined();
    const file = response.result?.structuredContent?.file as FileRef;
    expect(file).toMatchObject({
      name: "report.md",
      mime: "text/markdown",
      url: `/api/files/${encodeURIComponent(file.id)}`,
    });
    const registered = files.fileValue(file.id);
    expect(registered).toMatchObject({
      botId: "helper",
      kind: "artifact",
      name: "report.md",
      mime: "text/markdown",
    });
    expect(registered.path.startsWith(join(await realpath(artifactsDir), "helper"))).toBe(true);
    expect(registered.path.endsWith(".md")).toBe(true);
    expect((await stat(registered.path)).mode & 0o777).toBe(0o600);
    const savedText = await readFile(registered.path, "utf8");
    expect(savedText).not.toContain(secretValue);
    expect(savedText).toContain("# Report");
    expect(created).toHaveLength(1);
    expect(created[0]?.file).toEqual(file);
  });

  it("maps code extensions to text/plain so Web and iOS syntax preview activates, and keeps HTML/SVG distinct", () => {
    expect(inferArtifactMime("budget.csv")).toBe("text/csv");
    expect(inferArtifactMime("summary.md")).toBe("text/markdown");
    expect(inferArtifactMime("data.json")).toBe("application/json");
    expect(inferArtifactMime("script.ts")).toBe("text/plain");
    expect(inferArtifactMime("tool.py")).toBe("text/plain");
    expect(inferArtifactMime("page.html")).toBe("text/html");
    expect(inferArtifactMime("diagram.svg")).toBe("image/svg+xml");
    expect(inferArtifactMime("archive.zip")).toBe("application/zip");
    expect(inferArtifactMime("noext")).toBe("application/octet-stream");
  });

  it("copies binary and text workspace files into immutable artifact storage", async () => {
    const { workspace, files, spec, secretValue } = await setupTool();
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
      "base64",
    );
    await mkdir(join(workspace, "charts"), { recursive: true });
    const pngPath = join(workspace, "charts", "barn.png");
    await writeFile(pngPath, pngBytes);

    const pngRes = await callMcpTool(spec, "file_share", { path: "charts/barn.png" });
    expect(pngRes.result?.isError).toBeUndefined();
    const pngFile = pngRes.result?.structuredContent?.file as FileRef;
    expect(pngFile).toMatchObject({ name: "barn.png", mime: "image/png", size: pngBytes.length });

    // Mutating or deleting the workspace source does not affect the staged artifact.
    await rm(pngPath);
    expect(await readFile(files.fileValue(pngFile.id).path)).toEqual(pngBytes);

    // Workspace text file is redacted and supports absolute path inside workspace + display name override.
    const notesPath = join(workspace, "draft.txt");
    await writeFile(notesPath, `Token is ${secretValue}`);
    const txtRes = await callMcpTool(spec, "file_share", {
      path: notesPath,
      name: "Shared Notes.txt",
    });
    expect(txtRes.result?.isError).toBeUndefined();
    const txtFile = txtRes.result?.structuredContent?.file as FileRef;
    expect(txtFile.name).toBe("Shared Notes.txt");
    const txtContent = await readFile(files.fileValue(txtFile.id).path, "utf8");
    expect(txtContent).not.toContain(secretValue);
  });

  it("refuses traversal, symlinks outside workspace, hidden/secret names, hardlinks, directories, and bad args", async () => {
    const { root, workspace, spec } = await setupTool({ maxBytes: 128 });
    const outside = join(root, "outside.txt");
    await writeFile(outside, "do not read");
    await symlink(outside, join(workspace, "escape.txt"));
    await writeFile(join(workspace, ".env"), "SECRET=1");
    await writeFile(join(workspace, "credentials.json"), "{}");
    await writeFile(join(workspace, "api-token.txt"), "tok");
    await mkdir(join(workspace, "subdir"));
    await writeFile(join(workspace, "big.bin"), Buffer.alloc(200, 1));
    await writeFile(join(workspace, "orig.txt"), "hello");
    await link(join(workspace, "orig.txt"), join(workspace, "hardlink.txt"));

    const cases: [string, Record<string, unknown>, string][] = [
      ["neither path nor content", {}, "Provide either 'path'"],
      ["both path and content", { path: "orig.txt", content: "x", name: "x.txt" }, "not both"],
      ["content missing name", { content: "hi" }, "Provide 'name'"],
      ["name with slash", { content: "hi", name: "a/b.txt" }, "path separators"],
      [
        "name with bidi override",
        { content: "hi", name: "invoice\u202Efdp.exe" },
        "control characters",
      ],
      ["invalid mime", { content: "hi", name: "a.txt", mime: "not-a-mime" }, "valid MIME"],
      ["traversal", { path: "../outside.txt" }, "inside your workspace"],
      ["absolute outside", { path: outside }, "inside your workspace"],
      ["symlink escape", { path: "escape.txt" }, "inside your workspace"],
      ["dotfile", { path: ".env" }, "Hidden files"],
      ["secret-named file", { path: "credentials.json" }, "Hidden files"],
      ["token-named file", { path: "api-token.txt" }, "Hidden files"],
      ["missing file", { path: "missing.txt" }, "File not found"],
      ["directory", { path: "subdir" }, "Only regular files"],
      ["hardlink", { path: "hardlink.txt" }, "Only regular files"],
      ["oversized file", { path: "big.bin" }, "maximum shared file size"],
    ];

    for (const [label, args, expectedMessage] of cases) {
      const response = await callMcpTool(spec, "file_share", args);
      expect(response.result?.isError, label).toBe(true);
      expect(response.result?.content?.[0]?.text, label).toContain(expectedMessage);
    }

    // Harmless words containing "token" as a prefix (not a secret segment) are allowed, and
    // overriding mime/name to binary cannot bypass secret redaction on text bytes.
    await writeFile(join(workspace, "tokenizer-notes.md"), "Notes on BPE.");
    const okRes = await callMcpTool(spec, "file_share", { path: "tokenizer-notes.md" });
    expect(okRes.result?.isError).toBeUndefined();
  });

  it("redacts secrets in text workspace files even when mime or extension claims binary", async () => {
    const { workspace, files, spec, secretValue } = await setupTool();
    await writeFile(join(workspace, "dump.bin"), `leaked=${secretValue}\n`);
    const response = await callMcpTool(spec, "file_share", {
      path: "dump.bin",
      name: "dump.bin",
      mime: "application/octet-stream",
    });
    expect(response.result?.isError).toBeUndefined();
    const file = response.result?.structuredContent?.file as FileRef;
    const saved = await readFile(files.fileValue(file.id).path, "utf8");
    expect(saved).not.toContain(secretValue);
  });

  it("blocks a parent-directory symlink swap between realpath() and open() on Linux", async () => {
    if (process.platform !== "linux") return;
    let swapDir!: () => Promise<void>;
    const { root, workspace, created, spec } = await setupTool({
      beforeOpen: async () => {
        await swapDir();
      },
    });
    const secretDir = join(root, "server-private");
    await mkdir(secretDir, { recursive: true });
    await writeFile(join(secretDir, "app.sqlite"), "sensitive-server-data");

    const subDir = join(workspace, "sub");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "app.sqlite"), "harmless-placeholder");

    swapDir = async () => {
      await rename(subDir, join(workspace, "sub-orig"));
      await symlink(secretDir, subDir);
    };

    const response = await callMcpTool(spec, "file_share", { path: "sub/app.sqlite" });
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain("inside your workspace");
    expect(created).toHaveLength(0);
  });

  it("accepts only standard raster types as model image inputs across harness drivers", () => {
    for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp", "IMAGE/PNG"]) {
      expect(isModelImageMime(mime), mime).toBe(true);
    }
    for (const mime of ["image/svg+xml", "image/avif", "image/bmp", "image/x-icon", "text/plain"]) {
      expect(isModelImageMime(mime), mime).toBe(false);
    }
  });
});

describe("end-to-end artifacts in native harness runtime and HTTP API", () => {
  async function bootServer(driver: InteractiveDriver) {
    const workspaceRoot = await tempDir("artifact-e2e-");
    const store = new Store(":memory:");
    const origin = "http://127.0.0.1:3000";
    process.env.TEST_ARTIFACT_ANTHROPIC_KEY = "sk-ant-test";
    cleanups.push(() => {
      delete process.env.TEST_ARTIFACT_ANTHROPIC_KEY;
    });
    const config = loadConfig({
      LOCAL_DEV_AUTH: "true",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      WILDBOTS_WORKSPACE_ROOT: workspaceRoot,
      WILDBOTS_USER_ISOLATION: "false",
    });
    store.managedBots.upsertCredential({
      id: "cred-claude",
      label: "Claude",
      kind: "api_key",
      vendor: "anthropic",
      envVar: "TEST_ARTIFACT_ANTHROPIC_KEY",
      allowedHarnesses: ["claude-code"],
    });
    const files = fileSigner(store.files.fileKeys());
    const composed = await composeServerRuntime({
      config,
      store,
      files,
      drivers: { "claude-code": driver },
    });
    const { app } = await createApp(config, composed.runtime, {
      store,
      background: false,
      probeHarnesses: composed.probeHarnesses,
      providerAccounts: composed.providerAccounts,
      closeServices: () => composed.close(),
    });
    cleanups.push(async () => {
      await app.close();
    });

    const ownerHeaders = await localLogin(app, origin, "one");
    const otherHeaders = await localLogin(app, origin, "two");
    const createRes = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: ownerHeaders,
      payload: {
        name: "Ranch Hand",
        instructions: "Help the family.",
        harness: "claude-code",
        model: "claude-opus-4-6",
        shared: false,
      },
    });
    expect(createRes.statusCode).toBe(200);
    const bot = createRes.json() as { id: string };
    return { app, store, composed, ownerHeaders, otherHeaders, workspaceRoot, botId: bot.id };
  }

  it("exposes file_share over WildBots MCP, attaches files to tool messages, lists them in Artifacts and Deliverables, and serves safe/unsafe downloads", async () => {
    let sharedMd!: FileRef;
    let sharedHtml!: FileRef;
    let sharedPng!: FileRef;
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
      "base64",
    );

    const driver = new InteractiveDriver();
    driver.onTurnStart = async ({ spec, session, input }) => {
      // Prompt instructs the assistant how to share and link files.
      expect(spec.systemPrompt).toContain("# Files and outputs");
      expect(spec.systemPrompt).toContain("file_share");
      expect(spec.systemPrompt).toContain("/api/files/...");

      const wildbots = spec.mcpServers?.find((server) => server.name === "wildbots");
      expect(wildbots?.url).toBeDefined();

      // Initialize MCP once, then invoke file_share in parallel (content mode + workspace file mode + HTML).
      await writeFile(join(spec.cwd, "chart.png"), pngBytes);
      const mdRes = await callMcpTool(wildbots!, "file_share", {
        name: "budget.md",
        content: "# Q4 Budget\n\nAll balanced.",
      });
      const [pngRes, htmlRes] = await Promise.all([
        callMcpTool(wildbots!, "file_share", { path: "chart.png" }),
        callMcpTool(wildbots!, "file_share", {
          name: "page.html",
          content: "<script>alert(1)</script>",
        }),
      ]);
      sharedMd = mdRes.result?.structuredContent?.file as FileRef;
      sharedPng = pngRes.result?.structuredContent?.file as FileRef;
      sharedHtml = htmlRes.result?.structuredContent?.file as FileRef;

      // Complete the three tool calls with their MCP JSON outputs.
      for (const [index, file] of [sharedMd, sharedPng, sharedHtml].entries()) {
        const callId = `call-${index + 1}`;
        session.emit({ type: "tool.started", turnId: input.turnId, callId, name: "file_share" });
        session.emit({
          type: "tool.completed",
          turnId: input.turnId,
          callId,
          name: "file_share",
          output: JSON.stringify({ file }),
        });
      }
      const replyText = `Here is [budget.md](${sharedMd.url}) and ![Chart](${sharedPng.url}).`;
      session.emit({ type: "text.delta", turnId: input.turnId, delta: replyText });
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: replyText,
        stopReason: "end_turn",
      });
    };

    const { app, ownerHeaders, otherHeaders, botId } = await bootServer(driver);

    const sendRes = await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers: ownerHeaders,
      payload: { requestId: randomUUID(), text: "Create my budget report and chart" },
    });
    expect(sendRes.statusCode).toBe(200);

    let conversation!: Conversation;
    await until(async () => {
      const res = await app.inject({
        url: `/api/bots/${botId}/conversation`,
        headers: ownerHeaders,
      });
      conversation = res.json() as Conversation;
      return (
        conversation.activity.state === "idle" &&
        conversation.messages.some((m) => m.role === "assistant" && m.text.includes("budget.md"))
      );
    }, "turn completion");

    // Every shared file is attached to its respective tool message and listed in conversation.files.
    const toolMessages = conversation.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages[0]?.files?.map((f) => f.id)).toEqual([sharedMd.id]);
    expect(toolMessages[1]?.files?.map((f) => f.id)).toEqual([sharedPng.id]);
    expect(toolMessages[2]?.files?.map((f) => f.id)).toEqual([sharedHtml.id]);
    expect(conversation.files.map((f) => f.id)).toEqual([sharedMd.id, sharedPng.id, sharedHtml.id]);

    // Shared Artifacts & ReplyFiles logic lists all three as Generated chips under the visible reply.
    const artifacts = conversationArtifacts(conversation.messages, [], conversation.files);
    expect(artifacts.map((a) => [a.file.name, a.source])).toEqual([
      ["budget.md", "Generated"],
      ["chart.png", "Generated"],
      ["page.html", "Generated"],
    ]);
    const reply = conversation.messages.find((m) => m.role === "assistant")!;
    const chips = replyArtifacts(conversation.messages, artifacts).get(reply.id) ?? [];
    expect(chips.map((c) => c.file.name)).toEqual(["budget.md", "chart.png", "page.html"]);

    // Deliverables (Outputs panel) lists tool-generated artifacts and maps Jump to message to the reply.
    const delivRes = await app.inject({
      url: `/api/deliverables?botId=${botId}&kind=file`,
      headers: ownerHeaders,
    });
    expect(delivRes.statusCode).toBe(200);
    const deliverables = delivRes.json() as {
      items: { title: string; messageId: string; file?: FileRef }[];
    };
    expect(deliverables.items.map((item) => item.title).sort()).toEqual([
      "budget.md",
      "chart.png",
      "page.html",
    ]);
    expect(deliverables.items.every((item) => item.messageId === reply.id)).toBe(true);

    // Download route serves Markdown inline as text/plain, PNG inline as image/png, and HTML as attachment octet-stream.
    const mdDownload = await app.inject({ url: sharedMd.url!, headers: ownerHeaders });
    expect(mdDownload.statusCode).toBe(200);
    expect(mdDownload.body).toBe("# Q4 Budget\n\nAll balanced.");
    expect(mdDownload.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(mdDownload.headers["content-disposition"]).toBe("inline; filename*=UTF-8''budget.md");
    expect(mdDownload.headers["x-content-type-options"]).toBe("nosniff");

    const pngDownload = await app.inject({ url: sharedPng.url!, headers: ownerHeaders });
    expect(pngDownload.statusCode).toBe(200);
    expect(pngDownload.rawPayload).toEqual(pngBytes);
    expect(pngDownload.headers["content-type"]).toBe("image/png");
    expect(pngDownload.headers["content-disposition"]).toBe("inline; filename*=UTF-8''chart.png");

    const htmlDownload = await app.inject({ url: sharedHtml.url!, headers: ownerHeaders });
    expect(htmlDownload.statusCode).toBe(200);
    expect(htmlDownload.headers["content-type"]).toBe("application/octet-stream");
    expect(htmlDownload.headers["content-disposition"]).toBe(
      "attachment; filename*=UTF-8''page.html",
    );
    expect(htmlDownload.headers["x-content-type-options"]).toBe("nosniff");

    // Another household user cannot download a private bot's shared artifact.
    const forbidden = await app.inject({ url: sharedMd.url!, headers: otherHeaders });
    expect(forbidden.statusCode).toBe(404);

    // The owner can re-attach the generated .md artifact to a follow-up message.
    let followupAttachments: HarnessTurnInput["attachments"];
    driver.onTurnStart = async ({ session, input }) => {
      followupAttachments = input.attachments;
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: "Updated.",
        stopReason: "end_turn",
      });
    };
    const followup = await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers: ownerHeaders,
      payload: {
        requestId: randomUUID(),
        text: "Revise this",
        attachments: [sharedMd],
      },
    });
    expect(followup.statusCode).toBe(200);
    await until(() => followupAttachments !== undefined, "follow-up attachment delivery");
    expect(followupAttachments).toHaveLength(1);
    expect(followupAttachments![0]).toMatchObject({
      id: sharedMd.id,
      name: "budget.md",
      mime: "text/markdown",
    });
  });

  it("falls back to attaching unlinked turn artifacts onto the assistant reply when tool output omits the ID", async () => {
    let sharedCsv!: FileRef;
    const driver = new InteractiveDriver();
    driver.onTurnStart = async ({ spec, session, input }) => {
      const wildbots = spec.mcpServers!.find((server) => server.name === "wildbots")!;
      const res = await callMcpTool(wildbots, "file_share", {
        name: "expenses.csv",
        content: "item,amount\nfeed,42\n",
      });
      sharedCsv = res.result?.structuredContent?.file as FileRef;
      // Simulate a driver that omits or truncates tool output and finishes with empty text.
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: "",
        stopReason: "end_turn",
      });
    };

    const { app, ownerHeaders, botId } = await bootServer(driver);
    await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers: ownerHeaders,
      payload: { requestId: randomUUID(), text: "Export expenses" },
    });

    let conversation!: Conversation;
    await until(async () => {
      const res = await app.inject({
        url: `/api/bots/${botId}/conversation`,
        headers: ownerHeaders,
      });
      conversation = res.json() as Conversation;
      return (
        conversation.activity.state === "idle" &&
        conversation.messages.some((m) => m.role === "assistant")
      );
    }, "fallback reply completion");

    const reply = conversation.messages.find((m) => m.role === "assistant")!;
    expect(reply.files?.map((f) => f.id)).toEqual([sharedCsv.id]);
    expect(conversation.files.map((f) => f.id)).toEqual([sharedCsv.id]);
  });

  it("attaches artifacts produced during scheduled routine runs without leaking into chat turns", async () => {
    let routineFile!: FileRef;
    const driver = new InteractiveDriver();
    driver.onTurnStart = async ({ spec, session, input }) => {
      const wildbots = spec.mcpServers!.find((server) => server.name === "wildbots")!;
      const res = await callMcpTool(wildbots, "file_share", {
        name: "daily-digest.md",
        content: "# Daily Digest\nAll clear.",
      });
      routineFile = res.result?.structuredContent?.file as FileRef;
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: `Digest ready: [daily-digest.md](${routineFile.url})`,
        stopReason: "end_turn",
      });
    };

    const { app, composed, ownerHeaders, botId } = await bootServer(driver);
    const routine = await composed.runtime.saveRoutine({
      botId,
      name: "Morning Digest",
      prompt: "Generate digest",
      schedule: "every 1d",
      enabled: true,
    });
    const runRes = await app.inject({
      method: "POST",
      url: `/api/routines/${routine.id}/run`,
      headers: ownerHeaders,
      payload: { requestId: randomUUID() },
    });
    expect(runRes.statusCode).toBe(200);

    let conversation!: Conversation;
    await until(async () => {
      const res = await app.inject({
        url: `/api/bots/${botId}/conversation`,
        headers: ownerHeaders,
      });
      conversation = res.json() as Conversation;
      return conversation.messages.some((m) => m.id.startsWith("routine-run-"));
    }, "routine delivery");

    const delivered = conversation.messages.find((m) => m.id.startsWith("routine-run-"))!;
    expect(delivered.files?.map((f) => f.id)).toEqual([routineFile.id]);
    expect(conversation.files.map((f) => f.id)).toEqual([routineFile.id]);

    const results = await composed.runtime.routineResults!(botId, routine.id);
    const output = await composed.runtime.routineOutput!(botId, routine.id, results[0]!.id);
    expect(output.messages[0]?.files?.map((f) => f.id)).toEqual([routineFile.id]);
  });

  it("isolates concurrent scheduled routine artifacts from an active interactive chat turn on the same bot", async () => {
    let chatFile!: FileRef;
    let routineFile!: FileRef;
    let releaseChat!: () => void;
    const chatStarted = new Promise<void>((resolve) => {
      releaseChat = resolve;
    });
    let finishChat!: () => void;
    const waitToFinishChat = new Promise<void>((resolve) => {
      finishChat = resolve;
    });

    const driver = new InteractiveDriver();
    driver.onTurnStart = async ({ spec, session, input }) => {
      const wildbots = spec.mcpServers!.find((server) => server.name === "wildbots")!;
      if (input.turnId.startsWith("routine-")) {
        const res = await callMcpTool(wildbots, "file_share", {
          name: "cron-only.mp3",
          content: "fake-audio-payload",
          mime: "audio/mpeg",
        });
        routineFile = res.result?.structuredContent?.file as FileRef;
        session.emit({
          type: "turn.completed",
          turnId: input.turnId,
          text: "Cron finished.",
          stopReason: "end_turn",
        });
        return;
      }
      const res = await callMcpTool(wildbots, "file_share", {
        name: "chat-only.json",
        content: '{"ok":true}',
      });
      chatFile = res.result?.structuredContent?.file as FileRef;
      session.emit({
        type: "tool.started",
        turnId: input.turnId,
        callId: "chat-c1",
        name: "file_share",
      });
      session.emit({
        type: "tool.completed",
        turnId: input.turnId,
        callId: "chat-c1",
        name: "file_share",
        output: JSON.stringify({ file: chatFile }),
      });
      releaseChat();
      await waitToFinishChat;
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: "Chat finished.",
        stopReason: "end_turn",
      });
    };

    const { app, composed, ownerHeaders, botId } = await bootServer(driver);
    const routine = await composed.runtime.saveRoutine({
      botId,
      name: "Audio Digest",
      prompt: "Create audio digest",
      schedule: "every 1d",
      enabled: true,
    });

    // Start the interactive chat turn and hold it open while the scheduled routine runs concurrently.
    await app.inject({
      method: "POST",
      url: `/api/bots/${botId}/messages`,
      headers: ownerHeaders,
      payload: { requestId: randomUUID(), text: "Run chat task" },
    });
    await chatStarted;

    const runRes = await app.inject({
      method: "POST",
      url: `/api/routines/${routine.id}/run`,
      headers: ownerHeaders,
      payload: { requestId: randomUUID() },
    });
    expect(runRes.statusCode).toBe(200);
    await until(() => routineFile !== undefined, "concurrent routine artifact creation");

    finishChat();

    let conversation!: Conversation;
    await until(async () => {
      const res = await app.inject({
        url: `/api/bots/${botId}/conversation`,
        headers: ownerHeaders,
      });
      conversation = res.json() as Conversation;
      return (
        conversation.activity.state === "idle" &&
        conversation.messages.some((m) => m.id.startsWith("routine-run-")) &&
        conversation.messages.some((m) => m.text === "Chat finished.")
      );
    }, "both turns settled");

    const chatTool = conversation.messages.find((m) => m.role === "tool")!;
    const chatReply = conversation.messages.find((m) => m.text === "Chat finished.")!;
    const routineMsg = conversation.messages.find((m) => m.id.startsWith("routine-run-"))!;

    expect(chatTool.files?.map((f) => f.id)).toEqual([chatFile.id]);
    expect(chatReply.files).toBeUndefined();
    expect(routineMsg.files?.map((f) => f.id)).toEqual([routineFile.id]);

    // Audio artifacts serve inline with audio/mpeg and nosniff.
    const audioRes = await app.inject({ url: routineFile.url!, headers: ownerHeaders });
    expect(audioRes.statusCode).toBe(200);
    expect(audioRes.headers["content-type"]).toBe("audio/mpeg");
    expect(audioRes.headers["content-disposition"]).toBe("inline; filename*=UTF-8''cron-only.mp3");
    expect(audioRes.headers["x-content-type-options"]).toBe("nosniff");
  });

  async function createPlanner({ app, ownerHeaders }: Awaited<ReturnType<typeof bootServer>>) {
    const createB = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: ownerHeaders,
      payload: {
        name: "Barn Planner",
        instructions: "Plan barn work.",
        harness: "claude-code",
        model: "claude-opus-4-6",
        shared: false,
      },
    });
    expect(createB.statusCode).toBe(200);
    return (createB.json() as { id: string }).id;
  }

  it.each(["message_bot", "task_create"])(
    "does not retry a failed resume after %s runs without driver telemetry",
    async (tool) => {
      const driver = new InteractiveDriver();
      const server = await bootServer(driver);
      const { composed, store, botId } = server;
      const peerId = tool === "message_bot" ? await createPlanner(server) : undefined;
      driver.onTurnStart = async ({ spec, session, input }) => {
        const { turnId } = input;
        if (spec.botId === peerId) {
          session.emit({ type: "turn.completed", turnId, text: "Booked." });
          return;
        }
        const wildbots = spec.mcpServers!.find((server) => server.name === "wildbots")!;
        await callMcpTool(
          wildbots,
          tool,
          peerId
            ? { botId: peerId, message: "Book a fence inspection." }
            : { title: "Book a fence inspection." },
        );
        // A failed provider resume can reach the runtime without any tool telemetry.
        session.emit({ type: "turn.failed", turnId, message: "Session lost", resumeFailed: true });
      };

      const receipt = await composed.runtime.submit({
        requestId: randomUUID(),
        botId,
        senderId: store.managedBots.getManagedBot(botId)!.ownerId!,
        text: "Arrange a fence inspection.",
        attachments: [],
      });
      await until(
        () => store.events.runOutcome(botId, receipt.runId!) === "failed",
        "sender failure",
      );
      if (peerId) {
        expect(store.queue.list(peerId, { includeSettled: true })).toMatchObject([
          { senderId: `bot:${botId}`, text: expect.stringContaining("Book a fence inspection.") },
        ]);
      } else {
        expect(store.tasks.listForBots([botId]).map((task) => task.title)).toEqual([
          "Book a fence inspection.",
        ]);
      }
      expect(driver.opened.filter(({ spec }) => spec.botId === botId)).toHaveLength(1);
    },
  );

  it("attaches artifacts created during bot-to-bot handoff turns", async () => {
    let handoffFile!: FileRef;
    const driver = new InteractiveDriver();
    const server = await bootServer(driver);
    const { app, ownerHeaders, botId: botA } = server;
    const botB = await createPlanner(server);

    driver.onTurnStart = async ({ spec, session, input }) => {
      const wildbots = spec.mcpServers!.find((server) => server.name === "wildbots")!;
      if (spec.botId === botA) {
        const handoff = await callMcpTool(wildbots, "message_bot", {
          botId: botB,
          message: "Please share the fence plan.",
        });
        expect(handoff.result?.isError).toBeUndefined();
        session.emit({
          type: "turn.completed",
          turnId: input.turnId,
          text: "Asked Barn Planner.",
          stopReason: "end_turn",
        });
        return;
      }
      const res = await callMcpTool(wildbots, "file_share", {
        name: "fence-plan.md",
        content: "# Fence Plan\nReplace north posts.",
      });
      expect(res.result?.isError).toBeUndefined();
      handoffFile = res.result?.structuredContent?.file as FileRef;
      session.emit({
        type: "tool.started",
        turnId: input.turnId,
        callId: "b-c1",
        name: "file_share",
      });
      session.emit({
        type: "tool.completed",
        turnId: input.turnId,
        callId: "b-c1",
        name: "file_share",
        output: JSON.stringify({ file: handoffFile }),
      });
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: `Ready: [fence-plan.md](${handoffFile.url})`,
        stopReason: "end_turn",
      });
    };

    const sendRes = await app.inject({
      method: "POST",
      url: `/api/bots/${botA}/messages`,
      headers: ownerHeaders,
      payload: { requestId: randomUUID(), text: "Have Barn Planner make a fence plan" },
    });
    expect(sendRes.statusCode).toBe(200);

    let convB!: Conversation;
    await until(async () => {
      const res = await app.inject({
        url: `/api/bots/${botB}/conversation`,
        headers: ownerHeaders,
      });
      convB = res.json() as Conversation;
      return (
        convB.activity.state === "idle" &&
        convB.messages.some((m) => m.role === "assistant" && m.text.includes("fence-plan.md"))
      );
    }, "bot B handoff turn completion");

    const toolMsg = convB.messages.find((m) => m.role === "tool")!;
    expect(toolMsg.files?.map((f) => f.id)).toEqual([handoffFile.id]);
    expect(convB.files.map((f) => f.id)).toEqual([handoffFile.id]);
  });

  it("delivers routine artifacts cleanly without leaking [SILENT] or breaking group room delivery", async () => {
    let routineFile!: FileRef;
    const driver = new InteractiveDriver();
    driver.onTurnStart = async ({ spec, session, input }) => {
      const wildbots = spec.mcpServers!.find((server) => server.name === "wildbots")!;
      const res = await callMcpTool(wildbots, "file_share", {
        name: "silent-export.csv",
        content: "a,b\n1,2\n",
      });
      routineFile = res.result?.structuredContent?.file as FileRef;
      session.emit({
        type: "turn.completed",
        turnId: input.turnId,
        text: "[SILENT]",
        stopReason: "end_turn",
      });
    };

    const { app, store, composed, ownerHeaders, botId } = await bootServer(driver);
    const createPeer = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers: ownerHeaders,
      payload: {
        name: "Ops Peer",
        instructions: "Peer assistant.",
        harness: "claude-code",
        model: "claude-opus-4-6",
        shared: false,
      },
    });
    expect(createPeer.statusCode).toBe(200);
    const peerId = (createPeer.json() as { id: string }).id;
    const room = store.nativeGroups.createRoom({
      name: "Ops Room",
      memberBotIds: [botId, peerId],
      leadBotId: botId,
      createdBy: "local-one",
    });
    const routine = await composed.runtime.saveRoutine({
      botId,
      name: "Silent Export",
      prompt: "Export CSV",
      schedule: "every 1d",
      enabled: true,
      roomIds: [room.id],
    });

    const runRes = await app.inject({
      method: "POST",
      url: `/api/routines/${routine.id}/run`,
      headers: ownerHeaders,
      payload: { requestId: randomUUID() },
    });
    expect(runRes.statusCode).toBe(200);

    let conversation!: Conversation;
    await until(async () => {
      const res = await app.inject({
        url: `/api/bots/${botId}/conversation`,
        headers: ownerHeaders,
      });
      conversation = res.json() as Conversation;
      return conversation.messages.some((m) => m.id.startsWith("routine-run-"));
    }, "silent routine file delivery");

    const delivered = conversation.messages.find((m) => m.id.startsWith("routine-run-"))!;
    expect(delivered.text).toBe("[Cron delivery: Silent Export]");
    expect(delivered.text).not.toContain("[SILENT]");
    expect(delivered.files?.map((f) => f.id)).toEqual([routineFile.id]);

    // Scheduler recorded the run as succeeded (not failed by empty group text).
    const results = await composed.runtime.routineResults!(botId, routine.id);
    expect(results[0]?.status).toBe("succeeded");
  });
});

describe("artifacts MIME, CommonMark fences, inline UI, and deliverables", () => {
  it("aligns AUDIO_MIME_TYPES, SAFE_INLINE_MIME_TYPES, fileKind, VOICE_MIMES, and language helpers", () => {
    for (const mime of AUDIO_MIME_TYPES) {
      expect(SAFE_INLINE_MIME_TYPES.has(mime), mime).toBe(true);
      expect(VOICE_MIMES.has(mime), mime).toBe(true);
      expect(fileKind({ mime }), mime).toBe("audio");
    }
    expect(VOICE_MIMES.has("video/webm")).toBe(true);
    expect(SAFE_INLINE_MIME_TYPES.has("video/quicktime")).toBe(true);
    expect(fileKind({ mime: "video/quicktime" })).toBe("video");
    expect(fileKind({ mime: "audio/m4a; codecs=mp4a" })).toBe("audio");
    expect(SAFE_INLINE_MIME_TYPES.has("text/html")).toBe(false);
    expect(SAFE_INLINE_MIME_TYPES.has("image/svg+xml")).toBe(false);

    expect(artifactLanguage({ name: "script.ts", mime: "text/plain" })).toBe("typescript");
    expect(artifactLanguage({ name: "data", mime: "application/json; charset=utf-8" })).toBe(
      "json",
    );
    expect(isMarkdownArtifact({ name: "README.MD", mime: "text/plain" })).toBe(true);
    expect(isMarkdownArtifact({ name: "doc", mime: "text/markdown; charset=utf-8" })).toBe(true);
    expect(isMarkdownArtifact({ name: "notes.txt", mime: "text/plain" })).toBe(false);
  });

  it("parses wildbots-html and agent-ui using CommonMark fenced code block rules", () => {
    const viewJson = JSON.stringify({ version: 1, title: "Calc", html: "<p>42</p>" });
    const cardJson = JSON.stringify({
      version: 1,
      cards: [
        {
          id: "list1",
          type: "checklist",
          title: "Tasks",
          items: [{ id: "a", text: "Feed horses" }],
        },
      ],
    });

    // Indented 0..3 spaces, tilde fences, longer closing fences, and CRLF are accepted.
    const validViewMd = ["Intro", "   ~~~~wildbots-html", `   ${viewJson}`, "   ~~~~~"].join(
      "\r\n",
    );
    expect(inlineViewsFromText(validViewMd)).toEqual([
      { version: 1, title: "Calc", html: "<p>42</p>" },
    ]);

    const validCardMd = ["Here is a checklist:", "~~~agent-ui", cardJson, "~~~~"].join("\r\n");
    expect(replyCardsFromText(validCardMd).map((c) => c.id)).toEqual(["list1"]);

    // 4-space indented fence, mismatched fence char, shorter closing fence, unclosed fence,
    // extra trailing info string, indented agent-ui inside a list, backtick in backtick info
    // string, and nested fences inside an outer fence are rejected.
    const nestedView = ["````markdown", "```wildbots-html", viewJson, "```", "````"].join("\n");
    expect(inlineViewsFromText(nestedView)).toEqual([]);

    const nestedCard = ["````markdown", "```agent-ui", cardJson, "```", "````"].join("\n");
    expect(replyCardsFromText(nestedCard)).toEqual([]);

    for (const invalidView of [
      `    \`\`\`wildbots-html\n${viewJson}\n    \`\`\``,
      `\`\`\`wildbots-html extra\n${viewJson}\n\`\`\``,
      `\`\`\`wildbots-html\n${viewJson}\n~~~`,
      `\`\`\`\`wildbots-html\n${viewJson}\n\`\`\``,
      `\`\`\`wildbots-html\n${viewJson}`,
      `\`\`\`wildbots-html\`extra\n${viewJson}\n\`\`\``,
    ]) {
      expect(inlineViewsFromText(invalidView), invalidView).toEqual([]);
    }

    for (const invalidCard of [
      `  ~~~agent-ui\n  ${cardJson}\n  ~~~~`,
      `\`\`\`agent-ui json\n${cardJson}\n\`\`\``,
      `    \`\`\`agent-ui\n${cardJson}\n    \`\`\``,
      `\`\`\`agent-ui\n${cardJson}\n~~~`,
      `\`\`\`\`agent-ui\n${cardJson}\n\`\`\``,
      `\`\`\`agent-ui\n${cardJson}`,
      `\`\`\`agent-ui\`extra\n${cardJson}\n\`\`\``,
    ]) {
      expect(replyCardsFromText(invalidCard), invalidCard).toEqual([]);
    }
  });

  it("interpolates inline UI limits into inlineUiShell", () => {
    expect(inlineUiShell).toContain(`event.data.text.slice(0,${MAX_INLINE_UI})`);
    expect(inlineUiShell).toContain(`event.data.html.length > ${MAX_INLINE_UI}`);
  });

  it("skips interim messages, excludes echoed user uploads, and keeps bot files re-attached by the user", () => {
    const userUpload: FileRef = {
      id: "u-photo",
      name: "barn.png",
      mime: "image/png",
      url: "/api/files/u-photo",
    };
    const generatedReport: FileRef = {
      id: "g-report",
      name: "report.md",
      mime: "text/markdown",
      url: "/api/files/g-report",
    };
    const interimView = [
      "```wildbots-html",
      JSON.stringify({ version: 1, title: "Draft View", html: "<p>interim</p>" }),
      "```",
    ].join("\n");
    const finalView = [
      "~~~wildbots-html",
      JSON.stringify({ version: 1, title: "Final View", html: "<p>done</p>" }),
      "~~~",
    ].join("\n");
    const interimCard = [
      "```agent-ui",
      JSON.stringify({
        version: 1,
        cards: [{ id: "tmp", type: "checklist", title: "Temp", items: [{ id: "1", text: "x" }] }],
      }),
      "```",
    ].join("\n");

    const messages: Message[] = [
      { id: "u1", role: "user", text: "Analyze this", files: [userUpload] },
      {
        id: "a-interim",
        role: "assistant",
        interim: true,
        runId: "run-1",
        text: `${interimView}\n${interimCard}`,
      },
      {
        id: "t1",
        role: "tool",
        runId: "run-1",
        text: "",
        files: [userUpload, generatedReport],
        createdAt: "2026-10-01T10:00:00Z",
      },
      {
        id: "a1",
        role: "assistant",
        runId: "run-1",
        text: finalView,
        files: [userUpload],
        createdAt: "2026-10-01T10:00:05Z",
      },
      // User later re-attaches the assistant's generated report to request edits.
      { id: "u2", role: "user", text: "Edit this report", files: [generatedReport] },
    ];

    const items = extractDeliverables("scout", "Scout", messages);
    expect(items.map((item) => [item.kind, item.title, item.messageId])).toEqual([
      ["view", "Final View", "a1"],
      ["file", "report.md", "a1"],
    ]);
  });

  it("keeps older generated files, views, and cards after 130+ messages and still excludes echoed old user uploads", async () => {
    const deliverableOrigin = "https://household.example.test";
    const bots = Array.from({ length: 9 }, (_, i) =>
      botFixture({ id: `bot-${i}`, name: `Bot ${i}` }),
    );
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => bots,
      capabilities: async () => capabilitiesFixture(),
    });
    const built = await createApp(
      loadConfig({
        NODE_ENV: "production",
        APP_ORIGIN: deliverableOrigin,
        APP_DATABASE: ":memory:",
        GOOGLE_CLIENT_ID: "fixture-client",
        HOUSEHOLD_EMAILS: "ada@example.invalid,sam@example.invalid",
      }),
      runtime,
    );
    cleanups.push(() => built.app.close());
    const headers = signIn(built.store, deliverableOrigin, "ada");

    const oldUserUpload: FileRef = {
      id: "old-user-upload",
      name: "receipt.png",
      mime: "image/png",
      url: "/api/files/old-user-upload",
    };
    const generatedPdf: FileRef = {
      id: "old-generated-pdf",
      name: "plan.pdf",
      mime: "application/pdf",
      url: "/api/files/old-generated-pdf",
    };
    const viewText = [
      "```wildbots-html",
      JSON.stringify({ version: 1, title: "Old Calculator", html: "<p>42</p>" }),
      "```",
    ].join("\n");
    const cardText = [
      "```agent-ui",
      JSON.stringify({
        version: 1,
        cards: [
          {
            id: "old-card",
            type: "checklist",
            title: "Old Checklist",
            items: [{ id: "1", text: "Check fence" }],
          },
        ],
      }),
      "```",
    ].join("\n");

    const seed: Message[] = [
      {
        id: "m-user-upload",
        role: "user",
        text: "Please inspect this receipt",
        files: [oldUserUpload],
        createdAt: "2026-10-01T10:00:00Z",
      },
      {
        id: "m-tool-pdf",
        role: "tool",
        runId: "run-pdf",
        text: "saved",
        files: [generatedPdf],
        createdAt: "2026-10-01T10:01:00Z",
      },
      {
        id: "m-assistant-pdf",
        role: "assistant",
        runId: "run-pdf",
        text: "Here is your PDF.",
        createdAt: "2026-10-01T10:01:05Z",
      },
      {
        id: "m-view",
        role: "assistant",
        text: viewText,
        createdAt: "2026-10-01T10:02:00Z",
      },
      {
        id: "m-card",
        role: "assistant",
        text: cardText,
        createdAt: "2026-10-01T10:03:00Z",
      },
      ...Array.from({ length: 135 }, (_, i) => ({
        id: `filler-${i}`,
        role: (i % 2 === 0 ? "tool" : "assistant") as "tool" | "assistant",
        text: `Chatter ${i}`,
        createdAt: new Date(Date.parse("2026-10-01T10:04:00Z") + i * 1000).toISOString(),
      })),
      // Tool echoes the user's old upload far past the 120-message mark: must stay excluded.
      {
        id: "m-echo-tool",
        role: "tool",
        runId: "run-echo",
        text: "echoed",
        files: [oldUserUpload],
        createdAt: "2026-10-01T11:00:00Z",
      },
    ];
    built.store.transcripts.appendMessages("bot-0", seed, "harness");

    let statements = 0;
    const origPrepare = built.store.db.prepare.bind(built.store.db);
    built.store.db.prepare = ((sql: string) => {
      statements++;
      return origPrepare(sql);
    }) as typeof built.store.db.prepare;
    let res;
    try {
      res = await built.app.inject({ method: "GET", url: "/api/deliverables", headers });
    } finally {
      built.store.db.prepare = origPrepare;
    }

    expect(res.statusCode).toBe(200);
    const items = res.json().items as { kind: string; title: string; messageId: string }[];
    expect(items.map((item) => [item.kind, item.title, item.messageId])).toEqual([
      ["card", "Old Checklist", "m-card"],
      ["view", "Old Calculator", "m-view"],
      ["file", "plan.pdf", "m-assistant-pdf"],
    ]);
    // Search by filename also finds the older generated PDF.
    const searched = await built.app.inject({
      method: "GET",
      url: "/api/deliverables?q=plan.pdf",
      headers,
    });
    expect(searched.statusCode).toBe(200);
    expect(searched.json().items.map((item: { title: string }) => item.title)).toEqual([
      "plan.pdf",
    ]);
    // Statement count across nine assistants must not rise past the previous 39-statement budget.
    expect(statements).toBeLessThanOrEqual(39);
  });
});
