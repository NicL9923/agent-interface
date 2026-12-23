import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPromptBuilder } from "../src/server/harness/prompt-builder.js";
import { fileSigner } from "../src/server/file-signer.js";
import { checkInPrompt, morningBriefPrompt } from "../src/server/main-assistant.js";
import { createArtifactMcpTools } from "../src/server/mcp/artifact-tools.js";
import { createComputerMcpTools } from "../src/server/mcp/computer-tools.js";
import { createConfirmationMcpTools } from "../src/server/mcp/confirmation-tools.js";
import { createListMcpTools } from "../src/server/mcp/list-tools.js";
import { createMacMcpTools } from "../src/server/mcp/mac-tools.js";
import { createTaskMcpTools } from "../src/server/mcp/task-tools.js";
import { createTranscriptMcpTools } from "../src/server/mcp/transcript-tools.js";
import { createVaultMcpTools } from "../src/server/mcp/vault-tools.js";
import { createWildbotsMcpServer, type McpToolDefinition } from "../src/server/mcp/wildbots-mcp.js";
import { memoryToolProvider } from "../src/server/native-harness.js";
import { SecretRepository } from "../src/server/store-secrets.js";
import { Store } from "../src/server/store.js";
import { buildBrainDumpPrompt } from "../src/shared/brain-dump.js";
import type { ManagedBotRecord } from "../src/shared/harness.js";

/** Characters. Every turn of every assistant pays for these, so growth should be on purpose. */
const BUDGET = { systemPrompt: 8_500, toolList: 22_500 };

const unused = () => {
  throw new Error("Listing tools must not run one.");
};

let directory: string;
let store: Store;
let server: Awaited<ReturnType<typeof createWildbotsMcpServer>> | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "prompt-hygiene-"));
  store = new Store(join(directory, "app.sqlite"));
  store.managedBots.upsertCredential({
    id: "test-key",
    label: "Test API key",
    vendor: "openai",
    kind: "api_key",
    allowedHarnesses: ["codex"],
    envVar: "OPENAI_API_KEY",
  });
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  store.close();
  await rm(directory, { recursive: true, force: true });
});

function assistant(id: string, overrides: Partial<ManagedBotRecord> = {}) {
  return store.managedBots.upsertManagedBot({
    id,
    name: id,
    description: "",
    instructions: "",
    harness: "codex",
    model: "gpt-5.4",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "alice",
    ownerOsUser: "wildbots",
    shared: false,
    credentialId: "test-key",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: ["wildbots"],
    ...overrides,
  });
}

/** What the WildBots MCP server lists for an owner's assistant with every tool family switched on. */
async function listTools(): Promise<McpToolDefinition[]> {
  // Mac tools are only listed for an assistant shown as this member's own.
  store.presentations.savePresentation("main", { shared: false, ownerId: "alice" });
  const secrets = new SecretRepository(store);
  const files = fileSigner(store.files.fileKeys());
  server = await createWildbotsMcpServer({
    store,
    secrets,
    turnRunning: () => true,
    onSecretRequest: async () => unused(),
    onMessageBot: async () => unused(),
    imageGeneration: { apiKey: "synthetic-image-key", outputDir: directory, files },
    extraToolProviders: [
      createArtifactMcpTools({ outputDir: directory, files, resolveWorkspaceDir: () => directory }),
      memoryToolProvider(store.memory, () => []),
      createTranscriptMcpTools({
        presentations: store.presentations,
        turnOrigin: () => undefined,
        transcripts: store.transcripts,
        redact: (_bot, text) => text,
      }),
      createTaskMcpTools(store.tasks),
      createListMcpTools({ store, requester: () => undefined }),
      createConfirmationMcpTools(store.confirmations, { turnOrigin: () => undefined }),
      createMacMcpTools({ store, relay: { invoke: async () => unused() } }),
      createVaultMcpTools({
        secrets,
        assertSession: () => {},
        browserBridge: { fillLoginFields: unused, fillTotpField: unused } as never,
        onRequestLogin: async () => unused(),
        onRequestCode: async () => unused(),
      }),
      createComputerMcpTools({
        backend: { execute: async () => unused() },
        onHandoffRequest: async () => unused(),
      }),
    ],
  });
  const { spec } = server.createSessionSpec({ botId: "main", ownerId: "alice", shared: false });
  const rpc = async (method: string, params?: unknown) => {
    const response = await fetch(spec.url!, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...spec.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await response.json()) as { result: { tools: McpToolDefinition[] } }).result;
  };
  await rpc("initialize", { protocolVersion: "2025-06-18" });
  return (await rpc("tools/list")).tools;
}

function promptBuilder() {
  return createPromptBuilder({
    store,
    drivers: { codex: { capabilities: { supportsMcp: true } } as never },
    resolvedComputer: { enabled: true } as never,
    imageGenerationAvailable: true,
    isDeleting: () => false,
  });
}

/** More memory and skills than a prompt holds, so the notes about what was left out appear. */
function overfill(botId: string) {
  store.memory.updateSettings(botId, { autoApply: true });
  for (let index = 0; index < 4; index += 1)
    store.memory.proposeMemoryEdit(
      botId,
      {
        op: "add",
        key: `fact-${index}`,
        kind: "memory",
        content: `Synthetic fact ${index}: ${"detail ".repeat(30)}`,
      },
      { origin: "learning", reason: "test" },
    );
  for (const slug of ["first-skill", "second-skill"]) {
    const outcome = store.memory.proposeSkillEdit(
      botId,
      { op: "create", slug, title: slug, description: "Synthetic.", body: "1. Do it." },
      { origin: "learning", reason: "test" },
    );
    if (outcome.status === "pending")
      store.memory.approveProposal(botId, outcome.revision.id, "user:test");
  }
  expect(store.memory.listEntries(botId, "active")).toHaveLength(4);
  expect(store.memory.listSkills(botId, "active")).toHaveLength(2);
  // Lowered after the fact, as a household member can: both now hold more than the prompt shows.
  store.memory.updateSettings(botId, { memoryCharBudget: 500, skillCountBudget: 1 });
}

/** Words shaped like one of our tool names. `computer_*` stands for the whole family. */
const toolMentions = (text: string) =>
  text.match(
    /\b(?:secret|memory|shared_memory|skill|task|conversation|computer|browser|vault|mac|file|image|action|message|list)_(?:[a-z_]+|\*)/g,
  ) ?? [];

function inputs(schema: unknown, path: string): { path: string; description?: unknown }[] {
  const { properties, items } = (schema ?? {}) as {
    properties?: Record<string, { description?: unknown; items?: unknown }>;
    items?: unknown;
  };
  return [
    ...Object.entries(properties ?? {}).flatMap(([name, child]) => [
      { path: `${path}.${name}`, description: child.description },
      ...inputs(child, `${path}.${name}`),
    ]),
    ...(items ? inputs(items, `${path}[]`) : []),
  ];
}

describe("prompt and tool hygiene", () => {
  it("names only tools that exist, in prompts and tool descriptions", async () => {
    assistant("main");
    assistant("helper");
    overfill("main");
    const tools = await listTools();
    const names = tools.map((tool) => tool.name);
    const everyFifteen = { member: "Alex", timezone: "America/Chicago", everyHours: 2 };
    const texts = {
      system: promptBuilder().systemPromptFor(store.managedBots.getManagedBot("main")!),
      checkIn: checkInPrompt(everyFifteen),
      brief: morningBriefPrompt({ ...everyFifteen, timeOfDay: "07:00" }),
      brainDump: buildBrainDumpPrompt("synthetic"),
      tools: JSON.stringify(tools),
    };
    expect(texts.system).toContain("not shown. Use memory_search");
    for (const [source, text] of Object.entries(texts))
      for (const mention of new Set(toolMentions(text))) {
        const exists = mention.endsWith("*")
          ? names.some((name) => name.startsWith(mention.slice(0, -1)))
          : names.includes(mention);
        expect(exists, `${source} names ${mention}`).toBe(true);
      }
  });

  it("names no tool to an assistant that has none", () => {
    assistant("main", { enabledMcpServers: [] });
    overfill("main");
    const prompt = promptBuilder().systemPromptFor(store.managedBots.getManagedBot("main")!);
    expect(prompt).toContain("more entries not shown");
    expect(prompt).toContain("1 more not shown");
    expect(toolMentions(prompt)).toEqual([]);
  });

  it("describes every tool input", async () => {
    assistant("main");
    const tools = await listTools();
    const undescribed = tools
      .flatMap((tool) => inputs(tool.inputSchema, tool.name))
      .filter((input) => typeof input.description !== "string" || !input.description.trim())
      .map((input) => input.path);
    expect(undescribed).toEqual([]);
  });

  it("keeps the fixed prompt and the tool list within budget", async () => {
    assistant("main");
    assistant("helper");
    const tools = await listTools();
    const { basePrompt } = promptBuilder().promptPartsFor(store.managedBots.getManagedBot("main")!);
    expect(basePrompt.length).toBeLessThanOrEqual(BUDGET.systemPrompt);
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(BUDGET.toolList);
  });
});
