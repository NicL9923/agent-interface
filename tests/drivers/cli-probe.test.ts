import { describe, expect, it } from "vitest";
import { childEnv } from "../../src/server/child-env.js";
import { compareVersions, probeCliVersion, runCli } from "../../src/server/harness/cli-probe.js";

describe("cli-probe", () => {
  it("caps runCli stdout and stderr byte output and preserves UTF-8 within the limit", async () => {
    const ok = await runCli(
      process.execPath,
      ["-e", 'process.stdout.write("héllo 🤠"); process.stderr.write("warn");'],
      { env: childEnv(), timeoutMs: 2_000, maxBytes: 64 },
    );
    expect(ok).toEqual({ kind: "exit", code: 0, stdout: "héllo 🤠", stderr: "warn" });

    const stdoutOverflow = await runCli(
      process.execPath,
      ["-e", 'process.stdout.write("a".repeat(200));'],
      { env: childEnv(), timeoutMs: 2_000, maxBytes: 64 },
    );
    expect(stdoutOverflow.kind).toBe("error");
    if (stdoutOverflow.kind === "error") {
      expect(stdoutOverflow.error.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    }

    const stderrOverflow = await runCli(
      process.execPath,
      ["-e", 'process.stderr.write("e".repeat(200));'],
      { env: childEnv(), timeoutMs: 2_000, maxBytes: 64 },
    );
    expect(stderrOverflow.kind).toBe("error");
    if (stderrOverflow.kind === "error") {
      expect(stderrOverflow.error.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    }
  });

  it("reports missing executables, timeouts, non-zero exits, and minimum version checks", async () => {
    expect(
      await probeCliVersion({
        command: "/nonexistent/wildbots-no-such-cli",
        args: ["--version"],
        env: childEnv(),
        timeoutMs: 2_000,
        label: "Demo CLI",
      }),
    ).toEqual({ available: false, reason: "Demo CLI is missing or not on PATH" });

    expect(
      await probeCliVersion({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 5000);"],
        env: childEnv(),
        timeoutMs: 80,
        label: "Demo CLI",
      }),
    ).toEqual({ available: false, reason: "Demo CLI version probe timed out" });

    expect(
      await probeCliVersion({
        command: process.execPath,
        args: ["-e", "console.log('1.4.9');"],
        env: childEnv(),
        timeoutMs: 2_000,
        label: "Demo CLI",
        minimum: "1.5.1",
      }),
    ).toEqual({
      available: false,
      version: "1.4.9",
      reason: "Demo CLI 1.4.9 is too old; upgrade to 1.5.1 or newer.",
    });

    expect(
      await probeCliVersion({
        command: process.execPath,
        args: ["-e", "console.error('2.0.0');"],
        env: childEnv(),
        timeoutMs: 2_000,
        label: "Demo CLI",
        streams: "stdout",
      }),
    ).toEqual({ available: false, reason: "Demo CLI returned no version" });

    expect(compareVersions("1.5.0", "1.5.1")).toBeLessThan(0);
    expect(compareVersions("1.5.1", "1.5.1")).toBe(0);
    expect(compareVersions("1.10.0-alpha.1", "1.5.1")).toBeGreaterThan(0);
  });
});
