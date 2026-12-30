// @vitest-environment node
import { childEnv } from "../../src/server/child-env.js";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JsonRpcError,
  MAX_CONSECUTIVE_STRAY_LINES,
  openJsonRpcStdio,
  sanitizeStderrExcerpt,
  stderrExcerpt,
} from "../../src/server/harness/json-rpc-stdio.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function spawnNodeRpc(
  script: string,
  options: Omit<Parameters<typeof openJsonRpcStdio>[0], "command" | "args" | "env"> = {},
) {
  const rpc = openJsonRpcStdio({
    command: process.execPath,
    args: ["-e", script],
    env: childEnv(),
    ...options,
  });
  cleanups.push(() => rpc.close());
  return rpc;
}

describe("sanitizeStderrExcerpt and stderrExcerpt", () => {
  it("strips ANSI control sequences and redacts tokens, auth headers, Google sign-in URLs, and home paths", () => {
    const home = homedir();
    const raw = [
      "\x1b[31mError:\x1b[0m request failed",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig",
      "Authorization: Basic dXNlcjpwYXNz",
      "x-api-key: ant-secret-key-999",
      "api_key=generic-secret-42 AIzaSyDummyGoogleApiKey1234567890",
      "keys sk-proj-abc123def456 ghp_1234567890abcdef1234 xoxb-123456-789012-abcdef",
      "visit https://accounts.google.com/o/oauth2/v2/auth?client_id=123&state=secret now",
      `reading ${home}/.config/app/token.json and /Users/alice/work and /Users/alice2/keep`,
    ].join(" | ");

    const sanitized = sanitizeStderrExcerpt(raw, "/Users/alice");
    expect(sanitized).not.toContain("\x1b[");
    expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(sanitized).not.toContain("dXNlcjpwYXNz");
    expect(sanitized).not.toContain("ant-secret-key-999");
    expect(sanitized).not.toContain("generic-secret-42");
    expect(sanitized).not.toContain("AIzaSyDummyGoogleApiKey1234567890");
    expect(sanitized).not.toContain("sk-proj-abc123def456");
    expect(sanitized).not.toContain("ghp_1234567890abcdef1234");
    expect(sanitized).not.toContain("xoxb-123456-789012-abcdef");
    expect(sanitized).not.toContain("accounts.google.com");
    expect(sanitized).not.toContain(home);
    expect(sanitized).toContain("Authorization: Bearer [REDACTED]");
    expect(sanitized).toContain("Authorization: Basic [REDACTED]");
    expect(sanitized).toContain("x-api-key: [REDACTED]");
    expect(sanitized).toContain("api_key=[REDACTED]");
    expect(sanitized).toContain("reading ~/.config/app/token.json");
    expect(sanitized).toContain("and ~/work");
    // Boundary check: sibling username must not be corrupted into ~2.
    expect(sanitized).toContain("/Users/alice2/keep");
  });

  it("extracts the last actionable Error/TypeError/fatal line from stack traces", () => {
    const stack = [
      "\x1b[33mwarn: starting up\x1b[0m",
      "Error: earlier non-fatal warning",
      "file:///app/index.js:12",
      "  throw new TypeError('boom');",
      "\x1b[31mTypeError: Cannot read properties of undefined (reading 'id')\x1b[0m",
      "    at handle (file:///app/index.js:12:9)",
      "    at main (file:///app/index.js:40:3)",
      "Node.js v24.22.2",
    ].join("\n");

    expect(stderrExcerpt(stack)).toBe(
      "TypeError: Cannot read properties of undefined (reading 'id')",
    );

    const gitFatal = "hint: something\nfatal: not a git repository\ndone";
    expect(stderrExcerpt(gitFatal)).toBe("fatal: not a git repository");
  });

  it("extracts Rust panic lines before trailing RUST_BACKTRACE note lines", () => {
    const twoLinePanic = [
      "2026-01-01 INFO boot",
      "Error: transient retry failed",
      "thread 'main' panicked at src/main.rs:42:5:",
      "index out of bounds: the len is 3 but the index is 5",
      "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
      "note: Some details are omitted, run with `RUST_BACKTRACE=full` for a verbose backtrace.",
    ].join("\n");

    expect(stderrExcerpt(twoLinePanic)).toBe(
      "thread 'main' panicked at src/main.rs:42:5: index out of bounds: the len is 3 but the index is 5",
    );

    const oneLinePanic = [
      "thread 'worker' panicked at 'tls init failed', src/tls.rs:9:3",
      "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    ].join("\n");

    expect(stderrExcerpt(oneLinePanic)).toBe(
      "thread 'worker' panicked at 'tls init failed', src/tls.rs:9:3",
    );
  });

  it("clips without splitting UTF-16 surrogate pairs and trims lone boundary surrogates", () => {
    // "abc" (3) + "😀" (2 code units: \uD83D\uDE00) + "def"
    const emojiLine = "abc😀def";
    expect(stderrExcerpt(emojiLine, 4)).toBe("abc");
    expect(stderrExcerpt(emojiLine, 5)).toBe("abc😀");
    // Leading lone low surrogate and trailing lone high surrogate are stripped cleanly.
    expect(stderrExcerpt("\uDE00Error: bad\uD83D", 100)).toBe("Error: bad");
  });
});

describe("openJsonRpcStdio transport resilience and diagnostics", () => {
  it("preserves peerMessage on JsonRpcError while respecting exposeDiagnostics on error.message", async () => {
    const script = `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "fail-with-message") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "secret peer detail" } }) + "\\n");
        } else if (msg.method === "fail-without-message") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32002 } }) + "\\n");
        }
      });
    `;

    const redactedRpc = spawnNodeRpc(script, { exposeDiagnostics: false });
    const redactedErr = await redactedRpc.request("fail-with-message").catch((e: unknown) => e);
    expect(redactedErr).toBeInstanceOf(JsonRpcError);
    expect(redactedErr).toMatchObject({
      code: -32001,
      message: "JSON-RPC fail-with-message failed (-32001)",
      peerMessage: "secret peer detail",
    });

    const missingMsgErr = await redactedRpc
      .request("fail-without-message")
      .catch((e: unknown) => e);
    expect(missingMsgErr).toBeInstanceOf(JsonRpcError);
    expect((missingMsgErr as JsonRpcError).peerMessage).toBeUndefined();

    const diagRpc = spawnNodeRpc(script, { exposeDiagnostics: true });
    const diagErr = await diagRpc.request("fail-with-message").catch((e: unknown) => e);
    expect(diagErr).toBeInstanceOf(JsonRpcError);
    expect(diagErr).toMatchObject({
      code: -32001,
      message: "secret peer detail",
      peerMessage: "secret peer detail",
    });
  });

  it("skips up to MAX_CONSECUTIVE_STRAY_LINES in non-strict mode, resets on valid frames, and fails past the limit", async () => {
    const notifications: string[] = [];
    const script = `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "emit-stray") {
          for (let i = 0; i < msg.params.count; i++) {
            const payload = i % 3 === 0 ? "plain log line " + i : i % 3 === 1 ? JSON.stringify({ log: i }) : JSON.stringify({ id: 999, stray: i });
            process.stdout.write(payload + "\\n");
          }
          if (msg.params.notifyAfter) {
            process.stdout.write(JSON.stringify({ method: "heartbeat", params: { ok: true } }) + "\\n");
          }
          if (msg.params.reply) {
            process.stdout.write(JSON.stringify({ id: msg.id, result: "ok" }) + "\\n");
          }
        }
      });
    `;

    const rpc = spawnNodeRpc(script, {
      onNotification: (n) => notifications.push(n.method),
    });

    // 100 consecutive stray lines followed by a valid notification resets the counter.
    await expect(
      rpc.request("emit-stray", {
        count: MAX_CONSECUTIVE_STRAY_LINES,
        notifyAfter: true,
        reply: true,
      }),
    ).resolves.toBe("ok");
    expect(notifications).toEqual(["heartbeat"]);

    // Another 100 consecutive stray lines still succeed because the counter was reset.
    await expect(
      rpc.request("emit-stray", {
        count: MAX_CONSECUTIVE_STRAY_LINES,
        notifyAfter: false,
        reply: true,
      }),
    ).resolves.toBe("ok");

    // 101 consecutive stray lines exceed the limit and shut down the transport.
    await expect(
      rpc.request("emit-stray", {
        count: MAX_CONSECUTIVE_STRAY_LINES + 1,
        notifyAfter: false,
        reply: false,
      }),
    ).rejects.toThrow("Invalid JSON-RPC message from process");
  });

  it("keeps strictJsonRpc failing immediately on the first malformed or non-2.0 stdout line", async () => {
    const malformedRpc = spawnNodeRpc(
      `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.once("line", () => process.stdout.write("not json\\n"));
      `,
      { strictJsonRpc: true },
    );
    await expect(malformedRpc.request("ping")).rejects.toThrow(
      "ACP agent sent malformed JSON on stdout",
    );

    const missingVersionRpc = spawnNodeRpc(
      `
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.once("line", (line) => {
        const msg = JSON.parse(line);
        process.stdout.write(JSON.stringify({ id: msg.id, result: "no-version" }) + "\\n");
      });
      `,
      { strictJsonRpc: true },
    );
    await expect(missingVersionRpc.request("ping")).rejects.toThrow(
      "Invalid JSON-RPC message from process",
    );
  });

  it("reports process exit code and sanitized stderr instead of a generic write error when stdin write races with child exit", async () => {
    vi.resetModules();
    let fakeChild!: EventEmitter & {
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
    };

    vi.doMock("node:child_process", async () => {
      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      return {
        ...actual,
        spawn: () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          // Simulate EPIPE on write followed shortly by stderr drain + process exit/close.
          stdin.write = ((
            _chunk: unknown,
            cb?: (error: Error | null | undefined) => void,
          ): boolean => {
            const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
            queueMicrotask(() => {
              stdin.emit("error", err);
              cb?.(err);
              setTimeout(() => {
                stderr.emit(
                  "data",
                  Buffer.from("\x1b[31mfatal: auth failed with Bearer topsecret123\x1b[0m\n"),
                );
                fakeChild.exitCode = 42;
                fakeChild.emit("exit", 42, null);
                fakeChild.emit("close", 42, null);
              }, 15);
            });
            return false;
          }) as typeof stdin.write;

          fakeChild = Object.assign(new EventEmitter(), {
            pid: 999_999,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            stdin,
            stdout,
            stderr,
            kill: vi.fn(),
          });
          return fakeChild;
        },
      };
    });
    cleanups.push(() => {
      vi.doUnmock("node:child_process");
      vi.resetModules();
    });

    const { openJsonRpcStdio: openMockedRpc } =
      await import("../../src/server/harness/json-rpc-stdio.js");

    // 1. With exposeDiagnostics: true, notify() reports exit code + sanitized stderr (not generic write error).
    const diagRpc = openMockedRpc({
      command: "mock-peer",
      args: [],
      env: childEnv(),
      exposeDiagnostics: true,
    });
    cleanups.push(() => diagRpc.close());
    const diagErr = await diagRpc.notify("initialized").catch((e: unknown) => e);
    expect(diagErr).toBeInstanceOf(Error);
    expect((diagErr as Error).message).toContain("JSON-RPC process exited with code 42");
    expect((diagErr as Error).message).toContain("fatal: auth failed with Bearer [REDACTED]");
    expect((diagErr as Error).message).not.toContain("topsecret123");
    expect((diagErr as Error).message).not.toContain("Could not write to JSON-RPC process");

    // 2. With exposeDiagnostics: false (default), reports exit code + byte count only, never raw stderr.
    const quietRpc = openMockedRpc({
      command: "mock-peer",
      args: [],
      env: childEnv(),
      exposeDiagnostics: false,
    });
    cleanups.push(() => quietRpc.close());
    const quietErr = await quietRpc.notify("initialized").catch((e: unknown) => e);
    expect(quietErr).toBeInstanceOf(Error);
    expect((quietErr as Error).message).toMatch(
      /^JSON-RPC process exited with code 42 \(captured \d+ stderr bytes\)$/,
    );
    expect((quietErr as Error).message).not.toContain("auth failed");
    expect((quietErr as Error).message).not.toContain("topsecret123");
  });

  it("never calls process.kill(-pid) when child.pid <= 1 during transport teardown", async () => {
    vi.resetModules();
    const killSpy = vi.spyOn(process, "kill");
    const childKill = vi.fn();
    let fakeChild!: EventEmitter & {
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
    };

    vi.doMock("node:child_process", async () => {
      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      return {
        ...actual,
        spawn: () => {
          fakeChild = Object.assign(new EventEmitter(), {
            pid: 1,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: childKill,
          });
          fakeChild.stdin.once("finish", () => {
            fakeChild.exitCode = 0;
            fakeChild.emit("close", 0, null);
          });
          return fakeChild;
        },
      };
    });
    cleanups.push(() => {
      killSpy.mockRestore();
      vi.doUnmock("node:child_process");
      vi.resetModules();
    });

    const { openJsonRpcStdio: openMockedRpc } =
      await import("../../src/server/harness/json-rpc-stdio.js");
    const rpc = openMockedRpc({ command: "mock-peer", args: [], env: childEnv() });
    await rpc.close();

    expect(killSpy).not.toHaveBeenCalled();
    expect(childKill).toHaveBeenCalledWith("SIGKILL");
  });
});
