// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  createAntigravityDriver,
  antigravityAttachmentBlocks,
} from "../../src/server/harness/antigravity-driver.js";
import type { HarnessAttachment, HarnessSessionSpec } from "../../src/server/harness/driver.js";

const fixture = fileURLToPath(
  new URL("../fixtures/harness/antigravity-mock-acp.mjs", import.meta.url),
);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "agy-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(version: string, options: Partial<HarnessSessionSpec> = {}) {
  const cwd = workspace();
  const log = join(cwd, "wire.ndjson");
  const driver = createAntigravityDriver({
    command: process.execPath,
    args: [fixture],
    geminiDir: join(cwd, "profile"),
    env: { AGY_FIXTURE_LOG: log, AGY_FIXTURE_VERSION: version, HARNESS_CONTRACT_DIR: cwd },
  });
  const session = await driver.openSession({
    botId: "test",
    sessionKey: "test",
    cwd,
    model: "gemini-4-neon",
    fullPermissions: true,
    mcpServers: [{ name: "wildbots", transport: "http", url: "http://127.0.0.1:1234/mcp" }],
    ...options,
  });
  cleanup.push(() => session.close());
  const wire = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  async function turn(text: string, attachments: HarnessAttachment[] = []) {
    const done = new Promise<void>((resolve, reject) => {
      session.events((event) => {
        if (event.type === "turn.completed") resolve();
        if (event.type === "turn.failed" || event.type === "question.asked")
          reject(new Error(event.type));
      });
    });
    await session.startTurn({ turnId: "turn", text, attachments });
    await done;
    return wire();
  }
  return { wire, turn, cwd };
}

it.each([
  ["1.5.25", false, false],
  ["1.5.26", true, false],
  ["1.6.7", true, true],
] as const)(
  "sends eager server names only when supported by agy %s",
  async (version, eager, resume) => {
    const { wire } = await open(version, {
      systemPrompt: "Hello",
      ...(resume ? { resumeSessionId: "prior" } : {}),
    });
    const request = wire().find((m) => m.method === (resume ? "session/load" : "session/new"));
    expect(request.params._meta).toEqual({
      antigravity: {
        systemPrompt: { append: "Hello" },
        ...(eager ? { eagerMcpServers: ["wildbots"] } : {}),
      },
    });
  },
);

it("suppresses MCP and cancels permission requests on no-tools turns even with conflicting permissions", async () => {
  const { turn } = await open("1.6.7", { noTools: true });
  const messages = await turn("contract question");
  expect(messages[0].argv).not.toContain("--dangerously-skip-permissions");
  expect(messages[0].argv).toContain("--include-default-customizations=false");
  const request = messages.find((m) => m.method === "session/new");
  expect(request.params.mcpServers).toEqual([]);
  expect(request.params._meta).toBeUndefined();
  expect(messages.find((m) => m.id === "contract-question").result).toEqual({
    outcome: { outcome: "cancelled" },
  });
});

function image(cwd: string, name: string, contents: string, size?: number): HarnessAttachment {
  const path = join(cwd, name);
  writeFileSync(path, contents, "binary");
  if (size) truncateSync(path, size);
  return { id: name, mime: "image/png", name, path };
}

it("links a GIF disguised as a PNG but keeps supported images inline", async () => {
  const { turn, cwd } = await open("1.6.7");
  const gif = image(cwd, "animated.png", "GIF89a");
  const png = image(cwd, "still.png", "\x89PNG\r\n\x1a\n");
  const messages = await turn("contract text", [gif, png]);
  const prompt = messages.find((m) => m.method === "session/prompt").params.prompt;
  expect(prompt.slice(1)).toMatchObject([
    { type: "resource_link", uri: pathToFileURL(gif.path).href, mimeType: "image/gif" },
    { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
  ]);
});

it("uses file links above 10 MiB per image or 30 MiB in one turn without charging rejected files", async () => {
  const cwd = workspace();
  const limit = 10 * 1024 * 1024;
  const one = image(cwd, "one.png", "\x89PNG\r\n\x1a\n", limit);
  const large = image(cwd, "large.png", "\x89PNG\r\n\x1a\n", limit + 1);
  const extra = image(cwd, "extra.png", "\x89PNG\r\n\x1a\n");
  const blocks = await antigravityAttachmentBlocks([large, one, one, one, extra]);
  expect(blocks.map((b) => b.type)).toEqual([
    "resource_link",
    "image",
    "image",
    "image",
    "resource_link",
  ]);
});
