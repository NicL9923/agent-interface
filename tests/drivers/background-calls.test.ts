// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeDriver } from "../../src/server/harness/claude-driver.js";
import { createCodexDriver } from "../../src/server/harness/codex-driver.js";
import type { HarnessDriver, HarnessSessionSpec } from "../../src/server/harness/driver.js";
import { createGrokDriver } from "../../src/server/harness/grok-driver.js";
import { createPiDriver } from "../../src/server/harness/pi-driver.js";
import { cleanupTurnFixtures, turnFixture } from "../turn-engine-fixture.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/harness/${name}`, import.meta.url));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await cleanupTurnFixtures();
});

/** Opens a no-tools session on a real driver and returns what its mock CLI was launched with. */
async function launched(
  driver: (dir: string, log: string) => HarnessDriver,
  model: string,
): Promise<{ argv?: string[]; [key: string]: unknown }[]> {
  const dir = mkdtempSync(join(tmpdir(), "background-"));
  const log = join(dir, "wire.ndjson");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const spec: HarnessSessionSpec = {
    sessionKey: "maintenance-1",
    botId: "ranch",
    cwd: dir,
    model,
    systemPrompt: "Keep records.",
    fullPermissions: false,
    noTools: true,
  };
  const session = await driver(dir, log).openSession(spec);
  cleanups.push(() => session.close());
  await session.startTurn({ turnId: "t1", text: "hello" }).catch(() => {});
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const argvOf = (frames: { argv?: string[]; [key: string]: unknown }[]): string[] =>
  frames.find((f) => f.argv)?.argv ?? [];

describe("a call that needs no tools", () => {
  it("gives Claude Code no built-in tools and no other MCP servers", async () => {
    const frames = await launched(
      (dir, log) =>
        createClaudeDriver({
          command: process.execPath,
          args: [fixture("claude-mock-cli.mjs")],
          env: { CLAUDE_MOCK_RECORD: log },
          closeGraceMs: 500,
          killGraceMs: 500,
        }),
      "claude-sonnet-5-5",
    );
    const argv = argvOf(frames);
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).not.toContain("bypassPermissions");
  });

  it("keeps Codex read-only, with its shell and web search off", async () => {
    let log = "";
    const frames = await launched((dir, path) => {
      log = path;
      return createCodexDriver({
        command: process.execPath,
        args: [fixture("codex-mock-server.mjs"), "app-server"],
        versionArgs: [fixture("codex-mock-server.mjs"), "--version"],
        env: { CODEX_MOCK_SCENARIO: "contract", CODEX_MOCK_WIRE: path },
      });
    }, "gpt-6-sol");
    expect(log).not.toBe("");
    const thread = frames.find((frame) => frame.method === "thread/start")!.params;
    expect(thread).toMatchObject({
      sandbox: "read-only",
      approvalPolicy: "never",
      config: {
        web_search: "disabled",
        features: { shell_tool: false, unified_exec: false, apps: false, plugins: false },
      },
    });
  });

  it("starts Pi with every tool off", async () => {
    const frames = await launched(
      (dir, log) =>
        createPiDriver({
          command: process.execPath,
          args: [fixture("pi-mock-rpc.mjs")],
          env: { PI_MOCK_LOG: log, PI_MOCK_SESSION_DIR: dir },
          tempDir: dir,
        }),
      "openai/gpt-6-sol",
    );
    const argv = argvOf(frames);
    expect(argv).toContain("--no-tools");
    expect(argv).toContain("--no-extensions");
    expect(argv).not.toContain("--extension");
  });

  it("removes Grok's tools, search, memory and subagents", async () => {
    const frames = await launched(
      (_dir, log) =>
        createGrokDriver({
          command: process.execPath,
          args: [fixture("grok-mock-acp.mjs")],
          env: { GROK_FIXTURE_LOG: log },
        }),
      "grok-4.6",
    );
    const argv = argvOf(frames);
    const removed = argv[argv.indexOf("--disallowed-tools") + 1]!.split(",");
    expect(removed).toEqual(
      expect.arrayContaining(["run_terminal_cmd", "read_file", "search_replace", "CallMcpTool"]),
    );
    for (const flag of ["--disable-web-search", "--no-memory", "--no-subagents"])
      expect(argv).toContain(flag);
    // Grok takes these before its subcommand.
    expect(argv.indexOf("--disallowed-tools")).toBeLessThan(argv.indexOf("agent"));
  });

  it("is how background reviews run: short prompt, no tools, no MCP", async () => {
    const { store, driver, bot, submit } = await turnFixture({ backgroundMaintenance: true });
    store.memory.updateSettings(bot.id, { lastPrunedAt: Date.now() });
    store.transcripts.appendMessages(
      bot.id,
      Array.from({ length: 20 }, (_, index) => ({
        id: `seed-${index}`,
        role: "user" as const,
        text: `message ${index}`,
        createdAt: new Date().toISOString(),
      })),
      "harness",
    );
    await submit("r1", "Hello");
    const chat = await driver.session();
    chat.complete("Hi.");
    const review = await vi.waitFor(() => {
      const session = driver.opened.find((s) => s.spec.sessionKey.startsWith("maintenance-"));
      expect(session).toBeDefined();
      return session!;
    });
    expect(review.spec).toMatchObject({ noTools: true, fullPermissions: false });
    expect(review.spec.mcpServers).toBeUndefined();
    expect(review.spec.systemPrompt!.length).toBeLessThan(400);
    expect(review.spec.model).toBe(chat.spec.model);
    expect(chat.spec.noTools).toBeUndefined();
    expect(chat.spec.fullPermissions).toBe(true);
  });
});
