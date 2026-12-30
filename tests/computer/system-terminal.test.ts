/** Real PTY/tmux acceptance for src/server/terminal-host.ts under Bun. */

import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { SystemTerminal } from "../../src/server/terminal.js";
import { pinnedBun } from "../helpers/pinned-bun";

const HOST = fileURLToPath(new URL("../../src/server/terminal-host.ts", import.meta.url));
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

it(
  "preserves shell across reconnects, resizes, interrupts, scrubs env, and handles large pastes",
  { timeout: 60_000 },
  async ({ skip }) => {
    if (!hasTmux) skip("Real terminal acceptance requires tmux");
    const bun = await pinnedBun(skip);

    const directory = mkdtempSync(join(tmpdir(), "computer-terminal-"));
    const socket = join(directory, "tmux.sock");
    const session = `member-${"a".repeat(32)}`;
    const baseArgs = [
      "run",
      "--no-env-file",
      "--no-install",
      HOST,
      "--socket",
      socket,
      "--session",
      session,
      "--cwd",
      directory,
    ];

    const server = spawn(
      bun,
      [
        "run",
        "--no-env-file",
        "--no-install",
        HOST,
        "--serve",
        "--socket",
        socket,
        "--cwd",
        directory,
      ],
      { stdio: "ignore" },
    );

    const clients: ChildProcessWithoutNullStreams[] = [];

    const waitForTmux = async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (
          spawnSync("tmux", ["-N", "-S", socket, "show-options", "-s"], { stdio: "ignore" })
            .status === 0
        ) {
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("The independent tmux supervisor did not start");
    };

    const attach = (envOverride?: NodeJS.ProcessEnv) => {
      const proc = spawn(bun, baseArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: envOverride ?? {
          ...process.env,
          HERMES_TOKEN: "PRIVATE_SERVICE_FIXTURE",
          OPENAI_API_KEY: "PRIVATE_PROVIDER_FIXTURE",
        },
      });
      clients.push(proc);
      return proc;
    };

    const send = (proc: ChildProcessWithoutNullStreams, value: Record<string, unknown>) => {
      proc.stdin.write(`${JSON.stringify(value)}\n`);
    };

    const waitOutput = (
      proc: ChildProcessWithoutNullStreams,
      expected: string,
      timeoutMs = 20_000,
    ) =>
      new Promise<string>((resolve, reject) => {
        let pending = "";
        let output = "";
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(`Timed out waiting for ${JSON.stringify(expected)}: ${output.slice(-500)}`),
          );
        }, timeoutMs);
        const onData = (chunk: Buffer) => {
          pending += chunk.toString("utf8");
          let nl = pending.indexOf("\n");
          while (nl !== -1) {
            const line = pending.slice(0, nl);
            pending = pending.slice(nl + 1);
            const value = JSON.parse(line) as { type?: string; data?: string };
            if (value.type === "error") {
              cleanup();
              reject(new Error(`Terminal emitted error: ${line}`));
              return;
            }
            if (value.data) output += value.data;
            nl = pending.indexOf("\n");
          }
          if (output.includes(expected)) {
            cleanup();
            resolve(output);
          }
        };
        const onClose = () => {
          cleanup();
          reject(new Error(`Terminal exited before expected output: ${output.slice(-500)}`));
        };
        const cleanup = () => {
          clearTimeout(timer);
          proc.stdout.off("data", onData);
          proc.off("close", onClose);
        };
        proc.stdout.on("data", onData);
        proc.once("close", onClose);
      });

    try {
      await waitForTmux();
      const first = attach();
      send(first, { type: "resize", columns: 100, rows: 32 });
      send(first, {
        type: "input",
        data: `export COMPUTER_PERSISTED='shared-🌵'; printf '\\nENV=%s:%s SIZE=' "\${HERMES_TOKEN-unset}" "\${OPENAI_API_KEY-unset}"; stty size\n`,
      });
      // tmux's status line occupies one of the attached terminal rows.
      const output = await waitOutput(first, "ENV=unset:unset SIZE=31 100");
      expect(output).not.toContain("PRIVATE_SERVICE_FIXTURE");
      expect(output).not.toContain("PRIVATE_PROVIDER_FIXTURE");

      // Abrupt death of the attachment preserves the supervisor-owned shell.
      first.kill("SIGKILL");
      await new Promise((r) => first.once("exit", r));

      // Re-attach with USER and SHELL stripped (matching SystemTerminal.attach in production)
      // to verify Bun's os.userInfo() "unknown" fallback never breaks shell launch.
      const second = attach({ PATH: process.env.PATH, LANG: process.env.LANG });
      send(second, {
        type: "input",
        data: `printf '\\nPERSIST=%s SHELL=%s\\n' "$COMPUTER_PERSISTED" "$SHELL"\n`,
      });
      const secondOut = await waitOutput(second, "PERSIST=shared-🌵 SHELL=/");
      expect(secondOut).not.toContain("SHELL=unknown");

      // One foreground process prints the split marker and blocks so Ctrl-C always interrupts it.
      send(second, {
        type: "input",
        data: `node -e 'console.log("SLEEP_"+"READY"); setTimeout(() => {}, 30_000)'\n`,
      });
      await waitOutput(second, "SLEEP_READY");
      send(second, { type: "input", data: "\u0003printf '\\nINTERRUPT=%s\\n' survived\n" });
      await waitOutput(second, "INTERRUPT=survived");

      // Large paste arrives without loss or deadlock.
      const payload = Buffer.from("bounded-paste-🌵".repeat(8000), "utf8");
      const expectedHash = createHash("sha256").update(payload).digest("hex");
      // The marker is built from two parts so the echoed command never matches it, and no line ending is
      // expected after it because tmux may redraw the line first.
      const readerCode = `const crypto=require("node:crypto");const target=${payload.length};process.stdin.setRawMode(true);process.stdin.resume();const chunks=[];let got=0;console.log("RAW_"+"READY");process.stdin.on("data",(c)=>{chunks.push(c);got+=c.length;if(got>=target){const buf=Buffer.concat(chunks).subarray(0,target);process.stdin.setRawMode(false);console.log("PASTE_HASH="+crypto.createHash("sha256").update(buf).digest("hex"));process.exit(0);}});`;
      send(second, {
        type: "input",
        data: `node -e ${JSON.stringify(readerCode)}\n`,
      });
      await waitOutput(second, "RAW_READY");
      const text = payload.toString("utf8");
      for (let start = 0; start < text.length; start += 3000) {
        send(second, { type: "input", data: text.slice(start, start + 3000) });
      }
      await waitOutput(second, `PASTE_HASH=${expectedHash}`);

      execFileSync(bun, [...baseArgs, "--end"], { timeout: 5_000 });
      await new Promise((r) => second.once("exit", r));
      const hasSession = spawnSync("tmux", ["-S", socket, "has-session", "-t", `=${session}`], {
        stdio: "ignore",
      });
      expect(hasSession.status).not.toBe(0);
    } finally {
      for (const proc of clients) {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }
      spawnSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
      if (server.exitCode === null) server.kill("SIGTERM");
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("times out SystemTerminal.endSession with SIGKILL when the runtime hangs", async ({ skip }) => {
  if (spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0)
    skip("SystemTerminal requires tmux");
  const directory = mkdtempSync(join(tmpdir(), "terminal-end-timeout-"));
  const runtime = join(directory, "hang-runtime");
  writeFileSync(runtime, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(runtime, 0o755);
  try {
    const terminal = new SystemTerminal({
      stateDirectory: directory,
      cwd: directory,
      runtime,
    });
    // Stub availability probe so the test exercises endSession's spawn + timeout without a live tmux server.
    (terminal as unknown as { isAvailable: () => Promise<boolean> }).isAvailable = async () => true;
    await expect(terminal.endSession(`member-${"b".repeat(32)}`, 100)).rejects.toThrow(
      "Timed out ending terminal session",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it(
  "accepts more than 131,072 bytes of complete messages in one write and rejects an unterminated oversized line",
  { timeout: 30_000 },
  async ({ skip }) => {
    if (!hasTmux) skip("Real terminal acceptance requires tmux");
    const bun = await pinnedBun(skip);

    const directory = mkdtempSync(join(tmpdir(), "computer-terminal-burst-"));
    const socket = join(directory, "tmux.sock");
    const session = `member-${"c".repeat(32)}`;
    const baseArgs = [
      "run",
      "--no-env-file",
      "--no-install",
      HOST,
      "--socket",
      socket,
      "--session",
      session,
      "--cwd",
      directory,
    ];

    const server = spawn(
      bun,
      [
        "run",
        "--no-env-file",
        "--no-install",
        HOST,
        "--serve",
        "--socket",
        socket,
        "--cwd",
        directory,
      ],
      { stdio: "ignore" },
    );

    const clients: ChildProcessWithoutNullStreams[] = [];
    const waitForTmux = async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (
          spawnSync("tmux", ["-N", "-S", socket, "show-options", "-s"], { stdio: "ignore" })
            .status === 0
        ) {
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("The independent tmux supervisor did not start");
    };

    const attach = () => {
      const proc = spawn(bun, baseArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: process.env.PATH, LANG: process.env.LANG },
      });
      clients.push(proc);
      return proc;
    };

    const waitOutput = (
      proc: ChildProcessWithoutNullStreams,
      expected: string,
      timeoutMs = 10_000,
    ) =>
      new Promise<string>((resolve, reject) => {
        let pending = "";
        let output = "";
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(`Timed out waiting for ${JSON.stringify(expected)}: ${output.slice(-500)}`),
          );
        }, timeoutMs);
        const onData = (chunk: Buffer) => {
          pending += chunk.toString("utf8");
          let nl = pending.indexOf("\n");
          while (nl !== -1) {
            const line = pending.slice(0, nl);
            pending = pending.slice(nl + 1);
            const value = JSON.parse(line) as { type?: string; data?: string };
            if (value.type === "error") {
              cleanup();
              reject(new Error(`Terminal emitted error: ${line}`));
              return;
            }
            if (value.data) output += value.data;
            nl = pending.indexOf("\n");
          }
          if (output.includes(expected)) {
            cleanup();
            resolve(output);
          }
        };
        const onClose = () => {
          cleanup();
          reject(new Error(`Terminal exited before expected output: ${output.slice(-500)}`));
        };
        const cleanup = () => {
          clearTimeout(timer);
          proc.stdout.off("data", onData);
          proc.off("close", onClose);
        };
        proc.stdout.on("data", onData);
        proc.once("close", onClose);
      });

    try {
      await waitForTmux();
      const proc = attach();
      // 20 complete messages of 10,000 bytes each (> 200 KB total in one stdin.write).
      const chunkText = "p".repeat(10_000);
      const messages = Array.from({ length: 20 }, () => chunkText);
      const payload = Buffer.from(messages.join(""), "utf8");
      const expectedHash = createHash("sha256").update(payload).digest("hex");
      const readerCode = `const crypto=require("node:crypto");const target=${payload.length};process.stdin.setRawMode(true);process.stdin.resume();const chunks=[];let got=0;console.log("RAW_"+"READY");process.stdin.on("data",(c)=>{chunks.push(c);got+=c.length;if(got>=target){const buf=Buffer.concat(chunks).subarray(0,target);process.stdin.setRawMode(false);console.log("PASTE_HASH="+crypto.createHash("sha256").update(buf).digest("hex"));process.exit(0);}});`;
      proc.stdin.write(
        `${JSON.stringify({ type: "input", data: `node -e ${JSON.stringify(readerCode)}\n` })}\n`,
      );
      await waitOutput(proc, "RAW_READY");

      const burst = messages.map((data) => `${JSON.stringify({ type: "input", data })}\n`).join("");
      expect(Buffer.byteLength(burst, "utf8")).toBeGreaterThan(131_072);
      proc.stdin.write(burst);
      await waitOutput(proc, `PASTE_HASH=${expectedHash}`, 15_000);

      // A single unfinished line exceeding 131,072 bytes must be rejected with an error.
      const errorLine = new Promise<string>((resolve, reject) => {
        let pending = "";
        const timer = setTimeout(() => reject(new Error("Timed out waiting for error")), 5_000);
        proc.stdout.on("data", (chunk: Buffer) => {
          pending += chunk.toString("utf8");
          let nl = pending.indexOf("\n");
          while (nl !== -1) {
            const line = pending.slice(0, nl);
            pending = pending.slice(nl + 1);
            const value = JSON.parse(line) as { type?: string };
            if (value.type === "error") {
              clearTimeout(timer);
              resolve(line);
              return;
            }
            nl = pending.indexOf("\n");
          }
        });
      });
      proc.stdin.write(Buffer.alloc(131_073, 0x61));
      const emitted = JSON.parse(await errorLine) as { type: string; message: string };
      expect(emitted.type).toBe("error");
      const exitCode = await new Promise<number | null>((resolve) =>
        proc.exitCode !== null ? resolve(proc.exitCode) : proc.once("exit", resolve),
      );
      expect(exitCode).toBe(1);
    } finally {
      for (const proc of clients) {
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }
      spawnSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
      if (server.exitCode === null) server.kill("SIGTERM");
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("resolves SystemTerminal unavailable asynchronously when disabled", async () => {
  const terminal = new SystemTerminal(undefined);
  expect(await terminal.isAvailable()).toBe(false);
  expect(await terminal.getReason()).toContain("not enabled");
  expect(await terminal.sessions()).toEqual([]);
});
