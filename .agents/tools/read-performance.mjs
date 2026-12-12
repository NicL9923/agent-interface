// pnpm exec tsx .agents/tools/read-performance.mjs
// Run on the same host and runtime for both revisions. Timings are diagnostic, never CI thresholds.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";
import { hash } from "../../src/server/auth.ts";
import { loadConfig } from "../../src/server/config.ts";
import { fileKeys, fileSigner, generateFileKey } from "../../src/server/file-signer.ts";
import { createHarnessRuntime } from "../../src/server/harness/runtime.ts";
import { Store } from "../../src/server/store.ts";

async function measure(label, read) {
  const samples = [];
  for (let i = -3; i < 15; i++) {
    const start = performance.now();
    await read();
    if (i >= 0) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(label, samples[7].toFixed(3), "ms median");
}

const origin = "https://benchmark.invalid";
const email = "reader@example.invalid";
const workspaceRoot = mkdtempSync(join(tmpdir(), "wildbots-reads-"));
const store = new Store(":memory:");
const runtime = createHarnessRuntime({
  store,
  workspaceRoot,
  autoStart: false,
  drivers: {},
  files: fileSigner(fileKeys(generateFileKey())),
});
const { app } = await createApp(
  loadConfig({
    NODE_ENV: "test",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "sample",
    HOUSEHOLD_EMAILS: email,
  }),
  runtime,
  { store, background: false },
);

async function get(url) {
  const response = await app.inject({ url, headers: { origin, cookie: "session=benchmark" } });
  assert.equal(response.statusCode, 200, response.body.slice(0, 200));
  return response.json();
}

try {
  store.accounts.user({ id: "reader", name: "Reader", email });
  store.accounts.session(hash("benchmark"), "reader", "csrf", Date.now() + 600_000);
  store.managedBots.upsertCredential({
    id: "sample",
    label: "Sample",
    kind: "api_key",
    vendor: "openai",
    envVar: "BENCHMARK_PLACEHOLDER",
    allowedHarnesses: ["codex"],
  });
  const start = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 12; i++) {
    const id = "chat" + i;
    store.managedBots.upsertManagedBot({
      id,
      name: id,
      description: "",
      instructions: "",
      harness: "codex",
      model: "sample",
      provider: "openai",
      reasoning: "none",
      speed: "normal",
      ownerId: "reader",
      ownerOsUser: "",
      shared: true,
      credentialId: "sample",
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
    });
    store.transcripts.appendMessages(
      id,
      Array.from({ length: i === 0 ? 20000 : 2000 }, (_, j) => ({
        id: id + "-" + j,
        role: j % 8 === 0 ? "user" : "assistant",
        text: (j % 10 === 0 ? "needle " : "") + "word ".repeat(50),
        createdAt: new Date(start + j * 1000).toISOString(),
        ...(j % 500 === 0 && {
          files: [{ id: "file" + j, name: "report.txt", mime: "text/plain", size: 10 }],
        }),
      })),
      "local",
    );
  }
  await measure("Search across 12 assistants", async () => {
    const page = await get("/api/search?q=needle");
    assert.equal(page.hits.length, 20);
    assert.equal(page.hits[0].messageId, "chat0-19990");
  });
  await measure("Latest 20 turns of a 20,000-row chat", async () => {
    const page = await get("/api/bots/chat0/conversation?turns=20&compactTools=1");
    assert.equal(page.messages.length, 160);
    assert.equal(page.earlierFiles, 40);
  });
  await measure("Lean roster", async () => {
    assert.equal((await get("/api/bots?roster=lean")).length, 12);
  });
  const routine = store.nativeRoutines.create({
    botId: "chat0",
    name: "Sample",
    kind: "cron",
    scheduleExpr: "0 9 * * *",
    prompt: "Summarize",
  });
  let target;
  for (let i = 0; i < 2000; i++) {
    const { run } = store.nativeRoutines.claimManual(routine.id, start + i);
    store.nativeRoutines.recordCompletion(run.id, start + i, "a".repeat(1024), false);
    if (i === 1000) target = run.id;
  }
  await measure("One result among 2,000 runs", async () => {
    const output = await runtime.routineOutput("chat0", routine.id, target);
    assert.equal(output.messages[0].text.length, 1024);
  });
  for (let i = 0; i < 8; i++)
    store.secrets.setSecret(
      { kind: "bot", id: "chat0" },
      "key" + i,
      "synthetic-value-" + i,
      "reader",
    );
  const chunks = Array.from({ length: 500 }, (_, i) => "message ".repeat(i + 1));
  await measure("Redact 500 growing chunks", () => {
    // Copy this script to either revision to compare the same workload.
    const redact =
      store.secrets.streamRedactor?.("chat0") ??
      ((text) => store.secrets.redactStreamForBot("chat0", text));
    for (const chunk of chunks) assert.equal(redact(chunk), chunk);
  });
} finally {
  await app.close();
  rmSync(workspaceRoot, { recursive: true, force: true });
}
