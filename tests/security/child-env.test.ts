// @vitest-environment node
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { childEnv, SERVER_ONLY_ENVIRONMENT } from "../../src/server/child-env.js";
import { CONFIG_ENV_SPECS } from "../../src/server/config.js";
import { createAntigravityDriver } from "../../src/server/harness/antigravity-driver.js";
import { createClaudeDriver } from "../../src/server/harness/claude-driver.js";
import { createCodexDriver } from "../../src/server/harness/codex-driver.js";
import type { HarnessDriver, HarnessSessionSpec } from "../../src/server/harness/driver.js";
import { createGrokDriver } from "../../src/server/harness/grok-driver.js";
import { createNativeComputerService } from "../../src/server/harness/native-computer.js";
import { createPiDriver, PI_BRIDGE_EXTENSION_SOURCE } from "../../src/server/harness/pi-driver.js";
import { probeNativeAccountUsage } from "../../src/server/provider-usage.js";

/**
 * No child process may inherit the server's secrets. Each launch here runs a stand-in that writes
 * its environment to a file and exits, so what is checked is what a real CLI would have received.
 */

const SECRET_KEYS = CONFIG_ENV_SPECS.filter((spec) => "secret" in spec && spec.secret).map(
  (spec) => spec.key,
);
/** Set on the server and not registered anywhere: an allowlist drops it, a denylist would not. */
const UNREGISTERED = ["DATABASE_PASSWORD", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK"];
const secretValue = (key: string) => `synthetic-server-secret-${key.toLowerCase()}`;
const KEPT = {
  HTTPS_PROXY: "http://proxy.example:3128",
  no_proxy: "localhost",
  NODE_EXTRA_CA_CERTS: "/etc/ssl/synthetic-ca.pem",
  XDG_CONFIG_HOME: "/home/synthetic/.config",
  LC_ALL: "C.UTF-8",
  TMPDIR: tmpdir(),
};

let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wildbots-child-env-"));
  log = join(dir, "launches.ndjson");
  for (const key of [...SECRET_KEYS, ...UNREGISTERED]) vi.stubEnv(key, secretValue(key));
  for (const [key, value] of Object.entries(KEPT)) vi.stubEnv(key, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** An executable that records its environment, so it works as a command or as a script. */
function recorder(name = "recorder.cjs", after = "process.exit(0);") {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.env) + "\\n");
${after}
`,
  );
  chmodSync(path, 0o755);
  return path;
}

const launches = () =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>);

function expectNoServerSecrets(seen: Record<string, string>[], allowed: readonly string[] = []) {
  for (const env of seen) {
    for (const key of [...SECRET_KEYS, ...UNREGISTERED])
      if (!allowed.includes(key)) {
        expect(env[key], key).toBeUndefined();
        expect(Object.values(env), key).not.toContain(secretValue(key));
      }
  }
}

const quiet = (work: Promise<unknown> | undefined) => work?.catch(() => undefined);

const drivers: [string, (script: string) => HarnessDriver][] = [
  [
    "claude-code",
    (script) =>
      createClaudeDriver({
        command: process.execPath,
        args: [script],
        startupTimeoutMs: 5_000,
        probeTimeoutMs: 5_000,
      }),
  ],
  [
    "codex",
    (script) =>
      createCodexDriver({
        command: process.execPath,
        args: [script],
        versionArgs: [script, "--version"],
        requestTimeoutMs: 5_000,
      }),
  ],
  [
    "antigravity",
    (script) =>
      createAntigravityDriver({
        command: process.execPath,
        args: [script],
        geminiDir: join(dir, "gemini"),
        requestTimeoutMs: 5_000,
      }),
  ],
  [
    "grok",
    (script) =>
      createGrokDriver({
        command: process.execPath,
        args: [script],
        requestTimeoutMs: 5_000,
      }),
  ],
  [
    "pi",
    (script) =>
      createPiDriver({
        command: process.execPath,
        args: [script],
        tempDir: dir,
        requestTimeoutMs: 5_000,
      }),
  ],
];

const session = (env?: Record<string, string>): HarnessSessionSpec => ({
  botId: "bot",
  sessionKey: "session",
  cwd: dir,
  model: "model",
  fullPermissions: true,
  ...(env ? { env } : {}),
});

describe.each(drivers)("%s child processes", (_id, create) => {
  it("get the allowlist and none of the server's secrets on every kind of launch", async () => {
    const driver = create(recorder());
    await quiet(driver.probe());
    await quiet(driver.listModels());
    await quiet(driver.auth?.status?.({}));
    await quiet(driver.auth?.logout?.({}));
    await quiet(driver.auth?.startLogin?.({}));
    await quiet(driver.openSession(session()));
    await quiet(driver.close?.());

    const seen = launches();
    // At least a version probe and a session.
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expectNoServerSecrets(seen);
    for (const env of seen) {
      expect(env.PATH).toBe(process.env.PATH);
      expect(env).toMatchObject(KEPT);
    }
  });

  it("get the configured sign-in's key only because it was passed", async () => {
    const driver = create(recorder());
    await quiet(driver.openSession(session({ OPENAI_API_KEY: "sk-configured-sign-in" })));
    await quiet(driver.close?.());

    const seen = launches();
    expect(seen.at(-1)!.OPENAI_API_KEY).toBe("sk-configured-sign-in");
    expectNoServerSecrets(seen, ["OPENAI_API_KEY"]);
  });
});

describe("other child processes", () => {
  it("gives usage probes no server secrets", async () => {
    const script = recorder();
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    recorder("codex");
    await quiet(
      probeNativeAccountUsage(
        { harness: "codex", vendor: "openai", source: "cli_login" },
        { timeoutMs: 5_000 },
      ),
    );
    await quiet(
      probeNativeAccountUsage(
        { harness: "claude-code", vendor: "anthropic", source: "cli_login" },
        { timeoutMs: 5_000, claudeCommand: script },
      ),
    );
    await quiet(
      probeNativeAccountUsage(
        {
          harness: "antigravity",
          vendor: "google",
          source: "cli_login",
          env: { GEMINI_HOME: join(dir, "gemini") },
        },
        { timeoutMs: 5_000, agyCommand: script },
      ),
    );
    const seen = launches();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expectNoServerSecrets(seen);
  });

  it("gives the shared display and browser no server secrets", async () => {
    const computer = createNativeComputerService(
      {
        stateDirectory: join(dir, "computer"),
        chromeSandbox: true,
        display: ":99",
        geometry: "1280x800",
        // The display server listens long enough to be seen as ready; the browser only records.
        vncBin: recorder(
          "vnc",
          `const args = process.argv;
require("node:net").createServer((s) => s.end()).listen(args[args.indexOf("-rfbunixpath") + 1]);
setTimeout(() => process.exit(0), 10000);`,
        ),
        chromeBin: recorder("chrome"),
      },
      { sandboxProbe: async () => ({ state: "works" }) },
    );
    try {
      await quiet(
        Promise.resolve(
          computer.computerRequest({ action: "observe", actorId: "one", actorName: "Alice" }),
        ),
      );
      const seen = launches();
      expect(seen).toHaveLength(2);
      expectNoServerSecrets(seen);
      expect(seen[1]!.DISPLAY).toBe(":99");
    } finally {
      await computer.close();
    }
  });

  it("gives a stdio MCP server started inside Pi no server secrets or Pi keys", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-pi-sign-in");
    const config = join(dir, "mcp.json");
    const server = recorder("mcp");
    writeFileSync(
      config,
      JSON.stringify({ servers: [{ name: "stdio", transport: "stdio", command: server }] }),
    );
    const bridge = join(dir, "bridge.ts");
    writeFileSync(
      bridge,
      PI_BRIDGE_EXTENSION_SOURCE.replace(
        'import { Type } from "typebox";',
        "const Type = { Unsafe: (value: unknown) => value, Object: () => ({}) };",
      ),
    );
    vi.stubEnv("WILDBOTS_PI_MCP_CONFIG", config);
    const loaded = (await import(pathToFileURL(bridge).href)) as {
      default: (pi: unknown) => Promise<void>;
    };
    await loaded.default({ on: () => {}, registerTool: () => {} });

    const seen = launches();
    expect(seen).toHaveLength(1);
    expectNoServerSecrets(seen);
    expect(seen[0]).toMatchObject(KEPT);
  });

  it("cannot be asked to carry the server's own keys", () => {
    // Every registered secret that is not a vendor key for a sign-in is refused outright.
    expect([...SERVER_ONLY_ENVIRONMENT].sort()).toEqual(
      CONFIG_ENV_SPECS.filter((spec) => "secret" in spec && spec.secret && spec.section !== "voice")
        .map((spec) => spec.key)
        .sort(),
    );
    for (const key of SERVER_ONLY_ENVIRONMENT) {
      expect(() => childEnv({ values: { [key]: "value" } })).toThrow(key);
      expect(() => childEnv({ pass: [key] })).toThrow(key);
      expect(() => childEnv().with({ [key]: "value" })).toThrow(key);
    }
  });
});
