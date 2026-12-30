// @vitest-environment node
import { childEnv } from "../../src/server/child-env.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAntigravityDriver } from "../../src/server/harness/antigravity-driver.js";
import { createClaudeDriver } from "../../src/server/harness/claude-driver.js";
import {
  SUPERVISE_SCRIPT,
  signalGroup,
  terminateChildProcessEffect,
} from "../../src/server/harness/process-spawn.js";

const AGY_FIXTURE = fileURLToPath(
  new URL("../fixtures/harness/antigravity-mock-acp.mjs", import.meta.url),
);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs the cross-user supervisor directly (no sudo) around a Node child script. */
function supervise(childScript: string) {
  const sup = spawn(
    process.execPath,
    ["-e", SUPERVISE_SCRIPT, "--", "[]", "0", process.execPath, "-e", childScript],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  sup.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  cleanups.push(() => {
    if (sup.exitCode === null && sup.signalCode === null) sup.kill("SIGKILL");
  });
  const waitFor = (text: string) =>
    vi.waitFor(() => {
      if (!output.includes(text)) throw new Error(`Waiting for ${text}`);
    });
  return { sup, waitFor, output: () => output };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("cross-user process supervisor", () => {
  it("exits as soon as the command group stops on SIGTERM instead of waiting out the kill timer", async () => {
    const { sup, waitFor } = supervise('console.log("ready"); setInterval(() => {}, 1000);');
    await waitFor("ready");
    const started = Date.now();
    sup.kill("SIGTERM");
    const [code] = (await once(sup, "exit")) as [number | null];
    expect(code).toBe(143);
    // The kill timer is 1s; a prompt exit proves the child's exit cleared it.
    expect(Date.now() - started).toBeLessThan(600);
  });

  it("stops descendants left behind when the command exits on its own", async () => {
    const { sup, waitFor, output } = supervise(`
      const { spawn } = require("node:child_process");
      const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      console.log("orphan=" + orphan.pid);
      setTimeout(() => process.exit(3), 50);
    `);
    await waitFor("orphan=");
    const orphan = Number(/orphan=(\d+)/.exec(output())![1]);
    const [code] = (await once(sup, "exit")) as [number | null];
    expect(code).toBe(3);
    await vi.waitFor(() => expect(alive(orphan)).toBe(false));
  });

  it("relays SIGINT to the command and stays up while it handles the interrupt", async () => {
    const { sup, waitFor } = supervise(
      'process.on("SIGINT", () => console.log("got-sigint")); console.log("ready"); setInterval(() => {}, 1000);',
    );
    await waitFor("ready");
    sup.kill("SIGINT");
    await waitFor("got-sigint");
    expect(sup.exitCode).toBeNull();
    sup.kill("SIGTERM");
    expect((await once(sup, "exit"))[0]).toBe(143);
  });

  it("refuses to signal unsafe process groups (pid <= 1 or non-integer) in signalGroup and teardown", async () => {
    const killSpy = vi.spyOn(process, "kill");
    cleanups.push(() => killSpy.mockRestore());

    for (const unsafePid of [0, 1, -1, -42, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect(signalGroup(unsafePid, "SIGTERM")).toBe(false);
      expect(signalGroup(unsafePid, 0)).toBe(false);
    }
    expect(killSpy).not.toHaveBeenCalled();

    const fakeChild = Object.assign(new EventTarget(), {
      pid: 1,
      exitCode: 0,
      signalCode: null,
      once: vi.fn(),
      off: vi.fn(),
      kill: vi.fn(),
    });
    await Effect.runPromise(
      terminateChildProcessEffect(fakeChild as unknown as ReturnType<typeof spawn>, {
        processGroup: true,
        graceMs: 10,
        killWaitMs: 10,
      }),
    );
    expect(killSpy).not.toHaveBeenCalled();

    // Missing executable inside SUPERVISE_SCRIPT has no child.pid and must exit cleanly without signaling group 0.
    const missing = spawn(
      process.execPath,
      ["-e", SUPERVISE_SCRIPT, "--", "[]", "0", "/nonexistent-wildbots-binary-xyz"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    cleanups.push(() => {
      if (missing.exitCode === null && missing.signalCode === null) missing.kill("SIGKILL");
    });
    const [code] = (await once(missing, "exit")) as [number | null];
    expect(code).toBe(1);
  });
});

describe("harness drivers and stdio transports", () => {
  it("re-probes Claude Code on the next model listing after a failed probe", async () => {
    const dir = makeTempDir("wildbots-claude-probe-");
    const script = join(dir, "flaky-claude.mjs");
    const flag = join(dir, "healthy");
    writeFileSync(
      script,
      `#!/usr/bin/env node
import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  if (!existsSync(${JSON.stringify(flag)})) {
    console.error("temporarily unavailable");
    process.exit(1);
  }
  console.log("2.1.354 (Claude Code)");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn: true, email: "alice@example.test" }));
  process.exit(0);
}
`,
    );

    const driver = createClaudeDriver({
      command: process.execPath,
      args: [script],
      modelCacheTtlMs: 60_000,
    });

    const [first] = await driver.listModels();
    expect(first?.models.length).toBeGreaterThan(0);
    expect(first?.models.every((m) => !m.available)).toBe(true);
    expect(first?.warning).toContain("exited with 1");

    // Now the CLI becomes healthy — next listModels() must re-probe and recover!
    writeFileSync(flag, "ok");
    const [second] = await driver.listModels();
    expect(second?.authenticated).toBe(true);
    expect(second?.warning).toBeUndefined();
    expect(second?.models.some((m) => m.available)).toBe(true);
  });

  it("coalesces concurrent Antigravity model listings into one agy acp launch", async () => {
    const dir = makeTempDir("wildbots-agy-coalesce-");
    const logPath = join(dir, "launches.ndjson");
    const driver = createAntigravityDriver({
      command: process.execPath,
      args: [AGY_FIXTURE],
      geminiDir: join(dir, "gemini"),
      env: { AGY_FIXTURE_LOG: logPath },
      modelCacheTtlMs: 60_000,
    });

    const [a, b, c] = await Promise.all([
      driver.listModels(),
      driver.listModels(),
      driver.listModels(),
    ]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);

    const launches = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.includes('"argv"'));
    expect(launches).toHaveLength(1);
  });

  it("waits for cross-user teardown in JSON-RPC and ACP close, tolerating failures and bounding hangs", async () => {
    vi.resetModules();
    const closeProcessCalls: string[] = [];
    let mode: "slow-resolve" | "reject" | "hang" = "slow-resolve";
    const fakeChildren: ReturnType<typeof spawn>[] = [];

    vi.doMock("../../src/server/harness/process-spawn.js", async () => {
      const actual = await vi.importActual<
        typeof import("../../src/server/harness/process-spawn.js")
      >("../../src/server/harness/process-spawn.js");
      return {
        ...actual,
        HARNESS_PROCESS_GRACE_MS: 50,
        otherHarnessUser: (u?: string) => u,
        spawnHarnessProcess: () => {
          // Spawn a dummy process that ignores EOF until killed.
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], {
            stdio: "pipe",
          });
          fakeChildren.push(child);
          const close = async () => {
            closeProcessCalls.push(mode);
            if (mode === "slow-resolve") {
              // Longer than 3 * exitGraceMs (150ms) to prove openJsonRpcStdio waits for closeProcess!
              await new Promise((resolve) => setTimeout(resolve, 220));
              child.kill("SIGKILL");
              await once(child, "exit");
            } else if (mode === "reject") {
              child.kill("SIGKILL");
              throw new Error("sudo teardown failed");
            } else {
              // Simulate a permanently hanging closeProcess; fallback timer must bound close().
              await new Promise<void>(() => {});
            }
          };
          return { child, close };
        },
      };
    });
    cleanups.push(() => {
      vi.doUnmock("../../src/server/harness/process-spawn.js");
      vi.resetModules();
      for (const c of fakeChildren) {
        if (c.exitCode === null) c.kill("SIGKILL");
      }
    });

    const { AcpStdio, openJsonRpcStdio } =
      await import("../../src/server/harness/json-rpc-stdio.js");

    // 1. openJsonRpcStdio waits for closeProcess (> 3 * 50ms = 150ms) before resolving close().
    mode = "slow-resolve";
    const rpc = openJsonRpcStdio({
      command: "fake",
      args: [],
      env: childEnv(),
      osUser: "bob",
      exitGraceMs: 50,
      closeProcessTimeoutMs: 450,
    });
    const rpcStart = Date.now();
    await rpc.close();
    const rpcElapsed = Date.now() - rpcStart;
    expect(closeProcessCalls).toContain("slow-resolve");
    expect(rpcElapsed).toBeGreaterThanOrEqual(200);

    // 2. AcpStdio catches rejected closeProcess without unhandled rejection.
    mode = "reject";
    const acpReject = new AcpStdio({
      command: "fake",
      args: [],
      env: childEnv(),
      osUser: "bob",
      exitGraceMs: 50,
      closeProcessTimeoutMs: 450,
    });
    await expect(acpReject.close()).resolves.toBeUndefined();
    expect(closeProcessCalls).toContain("reject");

    // 3. AcpStdio bounds a hanging closeProcess via fallback timer.
    mode = "hang";
    const acpHang = new AcpStdio({
      command: "fake",
      args: [],
      env: childEnv(),
      osUser: "bob",
      exitGraceMs: 50,
      closeProcessTimeoutMs: 450,
    });
    const hangStart = Date.now();
    await expect(acpHang.close()).resolves.toBeUndefined();
    const hangElapsed = Date.now() - hangStart;
    expect(hangElapsed).toBeGreaterThanOrEqual(350);
    expect(hangElapsed).toBeLessThan(1_500);
  });

  it("tears down a cross-user Claude session through the supervisor close, not a direct signal", async () => {
    vi.resetModules();
    const claudeMock = fileURLToPath(
      new URL("../fixtures/harness/claude-mock-cli.mjs", import.meta.url),
    );
    const dir = makeTempDir("wildbots-claude-sudo-");
    let closeSudoCalled = 0;
    let stagingDir: string | undefined;
    const aclGrants: Array<{ file: string; user: string }> = [];
    let spawnedArgs: readonly string[] = [];
    const spawned: ReturnType<typeof spawn>[] = [];

    vi.doMock("../../src/server/harness/process-spawn.js", async () => {
      const actual = await vi.importActual<
        typeof import("../../src/server/harness/process-spawn.js")
      >("../../src/server/harness/process-spawn.js");
      return {
        ...actual,
        otherHarnessUser: (u?: string) => u,
        createCrossUserStagingDir: async () => {
          stagingDir = mkdtempSync(join(tmpdir(), "wildbots-claude-acl-"));
          return stagingDir;
        },
        grantStagingFileReadAcl: async (file: string, user: string) => {
          aclGrants.push({ file, user });
        },
        spawnHarnessProcess: (command: string, args: readonly string[], opts: { cwd: string }) => {
          spawnedArgs = args;
          // Spawn a child that responds to initialize, then stays alive ignoring stdin EOF so terminate() escalates!
          const child = spawn(
            command,
            [
              "-e",
              `
              const readline = require("node:readline");
              const rl = readline.createInterface({ input: process.stdin });
              rl.on("line", (line) => {
                const msg = JSON.parse(line);
                if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
                  process.stdout.write(JSON.stringify({
                    type: "control_response",
                    response: { subtype: "success", request_id: msg.request_id, response: {} }
                  }) + "\\n");
                }
              });
              setInterval(() => {}, 10000);
              `,
            ],
            { cwd: opts.cwd, stdio: "pipe" },
          );
          spawned.push(child);
          const exited = once(child, "exit");
          const close = async () => {
            closeSudoCalled++;
            if (child.exitCode === null) {
              child.kill("SIGKILL");
              await exited;
            }
          };
          return { child, close };
        },
      };
    });
    cleanups.push(() => {
      vi.doUnmock("../../src/server/harness/process-spawn.js");
      vi.resetModules();
      for (const c of spawned) {
        if (c.exitCode === null) c.kill("SIGKILL");
      }
    });

    const { createClaudeDriver: createMockedClaudeDriver } =
      await import("../../src/server/harness/claude-driver.js");
    const driver = createMockedClaudeDriver({
      command: process.execPath,
      args: [claudeMock],
      allowUserSwitch: true,
      getuid: () => 1000,
      closeGraceMs: 50,
      killGraceMs: 50,
    });

    const session = await driver.openSession({
      botId: "bot-1",
      sessionKey: "s-sudo",
      cwd: dir,
      model: "claude-sonnet-5-5",
      systemPrompt: "Cross-user instructions.",
      fullPermissions: false,
      osUser: "bob",
      mcpServers: [{ name: "test-mcp", transport: "http", url: "https://mcp.example.test" }],
    });

    expect(stagingDir).toBeDefined();
    expect(existsSync(stagingDir!)).toBe(true);
    expect(spawnedArgs).not.toContain("--append-system-prompt");
    const promptPath = spawnedArgs[spawnedArgs.indexOf("--append-system-prompt-file") + 1]!;
    expect(promptPath).toBe(join(stagingDir!, "system-prompt.md"));
    expect(aclGrants).toContainEqual({ file: promptPath, user: "bob" });

    const child = spawned[0]!;
    const directKillSpy = vi.spyOn(child, "kill");
    await session.close();

    // closeSudoProcess was called to tear down the child, NOT direct child.kill("SIGTERM") from ClaudeSession.signal()!
    expect(closeSudoCalled).toBe(1);
    expect(directKillSpy).not.toHaveBeenCalledWith("SIGTERM");
    expect(existsSync(stagingDir!)).toBe(false);
  });
});
