import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  recordAntigravityQuotaHit,
  resetAntigravityQuotaHit,
} from "../src/server/harness/antigravity-outcome.js";
import {
  parseAntigravityUsageOutput,
  parseClaudeUsageResponse,
  parseCodexRateLimitsResponse,
  probeNativeAccountUsage,
} from "../src/server/provider-usage.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeNodeCli(dir: string, name: string, scriptBody: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  const shPath = join(dir, name);
  writeFileSync(jsPath, scriptBody, "utf8");
  writeFileSync(
    shPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`,
    {
      mode: 0o755,
    },
  );
  chmodSync(shPath, 0o755);
  return shPath;
}

afterEach(() => {
  resetAntigravityQuotaHit();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("provider usage limits", () => {
  it("parses Codex rateLimits into Session, Weekly, and credit limit windows and reads rateLimitResetCredits", () => {
    const result = parseCodexRateLimitsResponse({
      rateLimits: {
        planType: "pro",
        primary: { usedPercent: 42, resetsAt: 1_800_000_000, windowDurationMins: 300 },
        secondary: { usedPercent: 77, resetsAt: 1_800_500_000, windowDurationMins: 10_080 },
        individualLimit: { remainingPercent: 25, resetsAt: 1_801_000_000 },
      },
      rateLimitResetCredits: { availableCount: 3 },
      resetCredits: { availableCount: 1 },
    });
    expect(result.plan).toBe("Pro");
    expect(result.bankedResets).toBe(3);
    expect(result.windows).toEqual([
      {
        label: "Session",
        usedPercent: 42,
        resetsAt: new Date(1_800_000_000 * 1000).toISOString(),
        detail: null,
        scope: "account",
      },
      {
        label: "Weekly",
        usedPercent: 77,
        resetsAt: new Date(1_800_500_000 * 1000).toISOString(),
        detail: null,
        scope: "account",
      },
      {
        label: "Monthly credit limit",
        usedPercent: 75,
        resetsAt: new Date(1_801_000_000 * 1000).toISOString(),
        detail: null,
        scope: "account",
      },
    ]);

    // Legacy resetCredits remains supported when rateLimitResetCredits is omitted.
    const legacy = parseCodexRateLimitsResponse({
      rateLimits: { planType: "plus" },
      resetCredits: { availableCount: 2 },
    });
    expect(legacy.bankedResets).toBe(2);
  });

  it.each([
    ["pro", "Pro"],
    ["prolite", "Pro 100"],
    ["promax", "Pro 500"],
    ["self_serve_business_prolite", "Business Premium"],
    ["self_serve_business_usage_based", "Business"],
    ["team", "Business"],
    ["business", "Business"],
    ["ent26", "Enterprise"],
    ["enterprise_cbp_automation", "Enterprise"],
    ["enterprise_cbp_usage_based", "Enterprise"],
    ["enterprise", "Enterprise"],
    ["edu_plus", "Edu"],
    ["edu_pro", "Edu"],
    ["edu", "Edu"],
    ["free", "Free"],
    ["go", "Go"],
    ["plus", "Plus"],
    ["custom_plan_v2", "Custom Plan V2"],
  ])("formats Codex planType %s as %s", (planType, expectedLabel) => {
    const result = parseCodexRateLimitsResponse({
      rateLimits: { planType },
    });
    expect(result.plan).toBe(expectedLabel);
  });

  it("parses Claude Code get_usage into Session, Weekly, model-scoped, and Monthly spend windows", () => {
    const result = parseClaudeUsageResponse({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 35, resets_at: "2026-11-29T18:00:00Z" },
        seven_day: { utilization: 62, resets_at: "2026-12-03T00:00:00Z" },
        model_scoped: [
          { display_name: "Opus", utilization: 80, resets_at: "2026-12-03T00:00:00Z" },
        ],
        extra_usage: { is_enabled: true, used_credits: 15, monthly_limit: 50 },
      },
    });
    expect(result.windows).toEqual([
      {
        label: "Session",
        usedPercent: 35,
        resetsAt: "2026-11-29T18:00:00.000Z",
        detail: null,
        scope: "account",
      },
      {
        label: "Weekly",
        usedPercent: 62,
        resetsAt: "2026-12-03T00:00:00.000Z",
        detail: null,
        scope: "account",
      },
      {
        label: "Weekly · Opus",
        usedPercent: 80,
        resetsAt: "2026-12-03T00:00:00.000Z",
        detail: null,
        scope: "model",
      },
      {
        label: "Monthly spend",
        usedPercent: 30,
        resetsAt: null,
        detail: null,
        scope: "account",
      },
    ]);
  });

  it("omits Monthly spend when Claude extra_usage has a zero monthly_limit", () => {
    const result = parseClaudeUsageResponse({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 10, resets_at: "2026-11-29T18:00:00Z" },
        extra_usage: {
          is_enabled: true,
          used_credits: 0,
          monthly_limit: 0,
          utilization: Number.NaN,
        },
      },
    });
    expect(result.windows).toEqual([
      {
        label: "Session",
        usedPercent: 10,
        resetsAt: "2026-11-29T18:00:00.000Z",
        detail: null,
        scope: "account",
      },
    ]);
  });

  it("hardens probeClaudeUsage flags and environment variables", async () => {
    const dir = makeTempDir("claude-usage-probe-");
    const capturePath = join(dir, "capture.json");
    const fakeClaude = makeFakeNodeCli(
      dir,
      "claude",
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

writeFileSync(
  ${JSON.stringify(capturePath)},
  JSON.stringify({
    argv: process.argv.slice(2),
    env: {
      ENABLE_CLAUDEAI_MCP_SERVERS: process.env.ENABLE_CLAUDEAI_MCP_SERVERS,
      CLAUDE_CODE_AUTO_CONNECT_IDE: process.env.CLAUDE_CODE_AUTO_CONNECT_IDE,
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: process.env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL,
      FORCE_CODE_TERMINAL: process.env.FORCE_CODE_TERMINAL,
    },
  }),
);

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.request?.subtype === "initialize") {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: { account: { subscriptionType: "max" } },
        },
      }) + "\\n",
    );
  } else if (msg.request?.subtype === "get_usage") {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            rate_limits_available: true,
            rate_limits: {
              five_hour: { utilization: 22, resets_at: "2026-12-11T05:00:00Z" },
            },
          },
        },
      }) + "\\n",
    );
  }
});
`,
    );

    const result = await probeNativeAccountUsage(
      {
        harness: "claude-code",
        vendor: "anthropic",
        source: "cli_login",
        env: { FORCE_CODE_TERMINAL: "1" },
      },
      { claudeCommand: fakeClaude, timeoutMs: 5_000 },
    );

    expect(result).toEqual({
      plan: "Max",
      windows: [
        {
          label: "Session",
          usedPercent: 22,
          resetsAt: "2026-12-11T05:00:00.000Z",
          detail: null,
          scope: "account",
        },
      ],
    });

    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
      argv: string[];
      env: Record<string, string | undefined>;
    };
    expect(captured.argv).toEqual([
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--settings",
      JSON.stringify({ disableAllHooks: true }),
      "--mcp-config",
      JSON.stringify({ mcpServers: {} }),
      "--strict-mcp-config",
    ]);
    expect(captured.env).toEqual({
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    });
    expect("FORCE_CODE_TERMINAL" in captured.env).toBe(false);
  });

  it("parses Antigravity usage JSON across groups, ignores epoch-0 resets, and rejects malformed payloads", () => {
    const parsed = parseAntigravityUsageOutput(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini 4",
                buckets: [
                  {
                    id: "g4-5h",
                    window: "5h",
                    remaining_fraction: 0.75,
                    reset_time: "2026-12-11T05:00:00Z",
                  },
                  {
                    id: "g4-weekly",
                    window: "weekly",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z",
                  },
                  {
                    id: "g4-bad",
                    window: "5h",
                    remaining_fraction: null,
                    reset_time: "2026-12-11T05:00:00Z",
                  },
                ],
              },
              {
                buckets: [
                  {
                    id: "fallback-custom",
                    name: "Daily burst",
                    remaining_fraction: 0.2,
                    reset_time: "2026-12-12T00:00:00Z",
                  },
                  {
                    id: "fallback-default",
                    remaining_fraction: -0.25,
                    reset_time: "1969-12-31T23:59:59Z",
                  },
                ],
              },
            ],
          },
        },
      }),
    );

    expect(parsed).toEqual({
      windows: [
        {
          label: "Gemini 4 · 5-hour",
          usedPercent: 25,
          resetsAt: "2026-12-11T05:00:00.000Z",
          detail: null,
          scope: "account",
        },
        {
          label: "Gemini 4 · Weekly",
          usedPercent: 0,
          resetsAt: null,
          detail: null,
          scope: "account",
        },
        {
          label: "Antigravity · Daily burst",
          usedPercent: 80,
          resetsAt: "2026-12-12T00:00:00.000Z",
          detail: null,
          scope: "account",
        },
        {
          label: "Antigravity · Quota",
          usedPercent: 100,
          resetsAt: null,
          detail: null,
          scope: "account",
        },
      ],
    });

    for (const invalid of [
      "not json",
      "null",
      JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } }),
      JSON.stringify({ status: "SUCCESS", command: { name: "other", data: { groups: [] } } }),
      JSON.stringify({
        status: "SUCCESS",
        command: { name: "usage", data: { groups: [{ name: "Empty", buckets: [] }] } },
      }),
    ]) {
      expect(parseAntigravityUsageOutput(invalid)).toEqual({ windows: [], transient: true });
    }
  });

  it("stages Antigravity OAuth token into a private temporary home, cleans env, and returns proactive windows", async () => {
    const dir = makeTempDir("agy-usage-proactive-");
    const profileDir = join(dir, "profile");
    const acpDir = join(profileDir, "antigravity-acp");
    mkdirSync(acpDir, { recursive: true });
    writeFileSync(join(acpDir, "antigravity-oauth-token"), "oauth-token-fixture", { mode: 0o600 });

    const capturePath = join(dir, "capture.json");
    const fakeAgy = makeFakeNodeCli(
      dir,
      "agy",
      `
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cliDir = join(process.env.HOME || "", ".gemini", "antigravity-cli");
const stagedPath = join(cliDir, "antigravity-oauth-token");
writeFileSync(
  ${JSON.stringify(capturePath)},
  JSON.stringify({
    argv: process.argv.slice(2),
    stagedToken: readFileSync(stagedPath, "utf8"),
    modes: {
      home: statSync(process.env.HOME || "").mode & 0o777,
      cliDir: statSync(cliDir).mode & 0o777,
      token: statSync(stagedPath).mode & 0o777,
    },
    env: {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      SSH_CONNECTION: process.env.SSH_CONNECTION,
      AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE,
      AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
      GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
      GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION,
      GOOGLE_GENAI_USE_VERTEXAI: process.env.GOOGLE_GENAI_USE_VERTEXAI,
      GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
      CLOUDSDK_CORE_PROJECT: process.env.CLOUDSDK_CORE_PROJECT,
      AGY_ACP_CCPA_PROJECT: process.env.AGY_ACP_CCPA_PROJECT,
      AGY_ACP_ENABLE_OAUTH: process.env.AGY_ACP_ENABLE_OAUTH,
      GEMINI_HOME: process.env.GEMINI_HOME,
      CHROME_CRASHPAD_PIPE_NAME: process.env.CHROME_CRASHPAD_PIPE_NAME,
      ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
    },
  }),
);
process.stdout.write(
  JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Pro",
            buckets: [
              {
                id: "5h",
                window: "5h",
                remaining_fraction: 0.6,
                reset_time: "2026-12-11T05:00:00Z",
              },
            ],
          },
        ],
      },
    },
  }),
);
`,
    );

    const result = await probeNativeAccountUsage(
      {
        harness: "antigravity",
        vendor: "google",
        source: "cli_login",
        env: {
          GEMINI_HOME: profileDir,
          GEMINI_API_KEY: "secret-key",
          GOOGLE_API_KEY: "google-key",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json",
          GOOGLE_CLOUD_PROJECT: "my-proj",
          GOOGLE_CLOUD_LOCATION: "us-central1",
          GOOGLE_GENAI_USE_VERTEXAI: "true",
          GCLOUD_PROJECT: "gcloud-proj",
          CLOUDSDK_CORE_PROJECT: "sdk-proj",
          AGY_ACP_CCPA_PROJECT: "ccpa-proj",
          AGY_ACP_ENABLE_OAUTH: "1",
          CHROME_CRASHPAD_PIPE_NAME: "crashpad",
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
      { agyCommand: fakeAgy, timeoutMs: 5_000 },
    );

    expect(result).toEqual({
      windows: [
        {
          label: "Gemini Pro · 5-hour",
          usedPercent: 40,
          resetsAt: "2026-12-11T05:00:00.000Z",
          detail: null,
          scope: "account",
        },
      ],
    });

    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
      argv: string[];
      stagedToken: string;
      modes: { home: number; cliDir: number; token: number };
      env: Record<string, string | undefined>;
    };
    expect(captured.argv).toEqual(["usage", "--json"]);
    expect(captured.stagedToken).toBe("oauth-token-fixture");
    const usageHome = captured.env.HOME ?? "";
    expect(usageHome.startsWith(join(tmpdir(), "agy-usage-"))).toBe(true);
    expect(usageHome.startsWith(profileDir)).toBe(false);
    expect(captured.env.USERPROFILE).toBe(usageHome);
    expect(captured.modes).toEqual({ home: 0o700, cliDir: 0o700, token: 0o600 });
    // The staged copy is deleted once the probe ends, and nothing is staged in the profile.
    expect(existsSync(usageHome)).toBe(false);
    expect(existsSync(join(profileDir, "usage-home"))).toBe(false);
    expect(captured.env.SSH_CONNECTION).toBeTruthy();
    expect(captured.env.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
    expect(captured.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    for (const stripped of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GCLOUD_PROJECT",
      "CLOUDSDK_CORE_PROJECT",
      "AGY_ACP_CCPA_PROJECT",
      "AGY_ACP_ENABLE_OAUTH",
      "GEMINI_HOME",
      "CHROME_CRASHPAD_PIPE_NAME",
      "ELECTRON_RUN_AS_NODE",
    ]) {
      expect(captured.env[stripped], `expected ${stripped} to be stripped`).toBeUndefined();
    }
  });

  it("handles Antigravity sign-in prompt, older CLI without usage subcommand, and reactive quota fallback", async () => {
    const dir = makeTempDir("agy-usage-errors-");
    const profileDir = join(dir, "profile");
    mkdirSync(profileDir, { recursive: true });
    const now = Date.parse("2026-11-29T12:00:00.000Z");

    const homeCapturePath = join(dir, "home-capture.json");
    const signInAgy = makeFakeNodeCli(
      dir,
      "agy-signin",
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(homeCapturePath)}, JSON.stringify({ HOME: process.env.HOME }));
process.stderr.write("Error: Please sign in to view account usage.\\n");
process.exit(1);
`,
    );

    // 1. Isolated GEMINI_HOME account without a token must NOT spawn agy against host HOME.
    const isolatedSignIn = await probeNativeAccountUsage(
      {
        harness: "antigravity",
        vendor: "google",
        source: "cli_login",
        env: { GEMINI_HOME: profileDir, HOME: "/custom/real-home" },
      },
      { agyCommand: signInAgy, now: () => now },
    );
    expect(isolatedSignIn).toEqual({
      windows: [],
      unavailableReason: "Sign in with Google to see Antigravity limits.",
    });
    expect(existsSync(homeCapturePath)).toBe(false);

    // 2. Host-home account (no GEMINI_HOME override) without a token preserves real HOME for Keychain/host login.
    const hostSignIn = await probeNativeAccountUsage(
      {
        harness: "antigravity",
        vendor: "google",
        source: "cli_login",
        env: { WILDBOTS_ANTIGRAVITY_GEMINI_DIR: profileDir, HOME: "/custom/real-home" },
      },
      { agyCommand: signInAgy, now: () => now },
    );
    expect(hostSignIn).toEqual({
      windows: [],
      unavailableReason: "Sign in with Google to see Antigravity limits.",
    });
    expect(JSON.parse(readFileSync(homeCapturePath, "utf8"))).toEqual({
      HOME: "/custom/real-home",
    });

    // Give the isolated profile a token so the following CLI error cases actually invoke agy.
    mkdirSync(join(profileDir, "antigravity-acp"), { recursive: true });
    writeFileSync(join(profileDir, "antigravity-acp", "antigravity-oauth-token"), "tok-test");

    const oldAgy = makeFakeNodeCli(
      dir,
      "agy-old",
      `
process.stderr.write('error: unexpected argument "usage" found\\n');
process.exit(2);
`,
    );
    const oldNoHit = await probeNativeAccountUsage(
      {
        harness: "antigravity",
        vendor: "google",
        source: "cli_login",
        env: { GEMINI_HOME: profileDir },
      },
      { agyCommand: oldAgy, now: () => now },
    );
    expect(oldNoHit).toEqual({
      windows: [],
      unavailableReason: "Update Antigravity to 1.5.22 or newer to see limits.",
    });

    const brokenAgy = makeFakeNodeCli(
      dir,
      "agy-broken",
      `
process.stderr.write("network timeout\\n");
process.exit(1);
`,
    );
    const brokenNoHit = await probeNativeAccountUsage(
      {
        harness: "antigravity",
        vendor: "google",
        source: "cli_login",
        env: { GEMINI_HOME: profileDir },
      },
      { agyCommand: brokenAgy, now: () => now },
    );
    expect(brokenNoHit).toEqual({ windows: [], transient: true });

    // A copy left in the profile by older builds is removed, so signed-out accounts stay clean.
    const legacyCliDir = join(profileDir, "usage-home", ".gemini", "antigravity-cli");
    const stagedToken = join(legacyCliDir, "antigravity-oauth-token");
    mkdirSync(legacyCliDir, { recursive: true });
    writeFileSync(stagedToken, "tok-old-copy");
    rmSync(join(profileDir, "antigravity-acp", "antigravity-oauth-token"));
    const afterSignOut = await probeNativeAccountUsage(
      {
        harness: "antigravity",
        vendor: "google",
        source: "cli_login",
        env: { GEMINI_HOME: profileDir },
      },
      { agyCommand: brokenAgy, now: () => now },
    );
    expect(afterSignOut.unavailableReason).toBe("Sign in with Google to see Antigravity limits.");
    expect(existsSync(stagedToken)).toBe(false);
    expect(existsSync(join(profileDir, "usage-home"))).toBe(false);

    // Restore token for reactive-hit fallback assertions across old CLI, error, and ENOENT.
    writeFileSync(join(profileDir, "antigravity-acp", "antigravity-oauth-token"), "tok-test");

    // With an active reactive hit, both old CLI and generic failure fall back to the recorded hit.
    recordAntigravityQuotaHit(
      profileDir,
      { resetAt: "2026-11-29T12:30:00.000Z", message: "quota" },
      now,
    );
    for (const command of [oldAgy, brokenAgy, join(dir, "does-not-exist")]) {
      const fallbackResult = await probeNativeAccountUsage(
        {
          harness: "antigravity",
          vendor: "google",
          source: "cli_login",
          env: { GEMINI_HOME: profileDir },
        },
        { agyCommand: command, now: () => now + 5_000 },
      );
      expect(fallbackResult.windows).toEqual([
        {
          label: "Quota",
          usedPercent: 100,
          resetsAt: "2026-11-29T12:30:00.000Z",
          detail: null,
          scope: "account",
        },
      ]);
    }
  });

  it.each([
    ["usage-home", ["usage-home"]],
    [".gemini", ["usage-home", ".gemini"]],
    ["antigravity-cli", ["usage-home", ".gemini", "antigravity-cli"]],
  ])(
    "a symlinked legacy %s directory cannot steer the Antigravity token write or cleanup",
    async (_name, linked) => {
      const dir = makeTempDir("agy-usage-symlink-");
      const profileDir = join(dir, "profile");
      mkdirSync(join(profileDir, "antigravity-acp"), { recursive: true });
      writeFileSync(join(profileDir, "antigravity-acp", "antigravity-oauth-token"), "tok-secret");
      // Something with write access to the profile pointed one legacy directory elsewhere, and
      // put files named like the token there.
      const outside = join(dir, "outside");
      const victims = [
        join(outside, "antigravity-oauth-token"),
        join(outside, "antigravity-cli", "antigravity-oauth-token"),
        join(outside, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      ];
      for (const victim of victims) {
        mkdirSync(join(victim, ".."), { recursive: true });
        writeFileSync(victim, "victim");
      }
      mkdirSync(join(profileDir, ...linked.slice(0, -1)), { recursive: true });
      symlinkSync(outside, join(profileDir, ...linked));
      const ranPath = join(dir, "agy-ran");
      const fakeAgy = makeFakeNodeCli(
        dir,
        "agy",
        `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const token = readFileSync(join(process.env.HOME || "", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8");
writeFileSync(${JSON.stringify(ranPath)}, JSON.stringify({ home: process.env.HOME, token }));
process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }));
`,
      );
      await probeNativeAccountUsage(
        {
          harness: "antigravity",
          vendor: "google",
          source: "cli_login",
          env: { GEMINI_HOME: profileDir },
        },
        { agyCommand: fakeAgy, now: () => Date.parse("2026-12-11T00:00:00Z") },
      );
      // agy still ran, from a private home outside both the profile and the link target.
      const ran = JSON.parse(readFileSync(ranPath, "utf8")) as { home: string; token: string };
      expect(ran.token).toBe("tok-secret");
      expect(ran.home.startsWith(profileDir)).toBe(false);
      expect(ran.home.startsWith(outside)).toBe(false);
      // Nothing outside was written or deleted.
      for (const victim of victims) expect(readFileSync(victim, "utf8")).toBe("victim");
      const files = (path: string): string[] =>
        readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory() ? files(join(path, entry.name)) : [join(path, entry.name)],
        );
      expect(files(outside).sort()).toEqual([...victims].sort());
    },
  );

  it.each(["token symlink", "token hard link", "directory symlink"])(
    "refuses an Antigravity OAuth %s",
    async (part) => {
      const dir = makeTempDir("agy-usage-token-link-");
      const profileDir = join(dir, "profile");
      const acp = join(profileDir, "antigravity-acp");
      const elsewhere = join(dir, "other-account");
      const name = "antigravity-oauth-token";
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, name), "some other secret");
      if (part !== "directory symlink") {
        mkdirSync(acp, { recursive: true });
        const link = part === "token symlink" ? symlinkSync : linkSync;
        link(join(elsewhere, name), join(acp, name));
      } else {
        mkdirSync(profileDir);
        symlinkSync(elsewhere, acp);
      }
      const ranPath = join(dir, "agy-ran");
      const fakeAgy = makeFakeNodeCli(
        dir,
        "agy",
        `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(ranPath)}, "ran");
`,
      );
      const result = await probeNativeAccountUsage(
        {
          harness: "antigravity",
          vendor: "google",
          source: "cli_login",
          env: { GEMINI_HOME: profileDir },
        },
        { agyCommand: fakeAgy, now: () => Date.parse("2026-12-11T00:00:00Z") },
      );
      expect(result).toEqual({
        windows: [],
        unavailableReason: "Sign in with Google to see Antigravity limits.",
      });
      expect(existsSync(ranPath)).toBe(false);
    },
  );

  it("deletes the staged Antigravity home when agy fails or times out", async () => {
    const dir = makeTempDir("agy-usage-dispose-");
    const profileDir = join(dir, "profile");
    mkdirSync(join(profileDir, "antigravity-acp"), { recursive: true });
    writeFileSync(join(profileDir, "antigravity-acp", "antigravity-oauth-token"), "tok");
    const homes: string[] = [];
    for (const [name, body] of [
      ["agy-fail", "process.exit(1);"],
      ["agy-hang", "setTimeout(() => {}, 60_000);"],
    ] as const) {
      const homePath = join(dir, `${name}-home`);
      const fakeAgy = makeFakeNodeCli(
        dir,
        name,
        `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(homePath)}, process.env.HOME || "");
${body}
`,
      );
      const result = await probeNativeAccountUsage(
        {
          harness: "antigravity",
          vendor: "google",
          source: "cli_login",
          env: { GEMINI_HOME: profileDir },
        },
        { agyCommand: fakeAgy, timeoutMs: 1_500, now: () => Date.parse("2026-12-11T00:00:00Z") },
      );
      expect(result).toEqual({ windows: [], transient: true });
      homes.push(readFileSync(homePath, "utf8"));
    }
    expect(new Set(homes).size).toBe(2);
    for (const home of homes) {
      expect(home.startsWith(join(tmpdir(), "agy-usage-"))).toBe(true);
      expect(existsSync(home)).toBe(false);
    }
  });

  it("probes OpenRouter credit limits", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { usage: 12.5, limit: 50, limit_remaining: 37.5, is_free_tier: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const orResult = await probeNativeAccountUsage(
      {
        harness: "pi",
        vendor: "openrouter",
        source: "stored_key",
        env: { OPENROUTER_API_KEY: "sk-or-test" },
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(orResult.windows).toEqual([
      {
        label: "Credit limit",
        usedPercent: 25,
        resetsAt: null,
        detail: "$12.50 of $50.00 used ($37.50 left)",
        scope: "account",
      },
    ]);
  });
});
