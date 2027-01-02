import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import type { HarnessDriver } from "../../src/server/harness/driver.js";
import { createProviderAccounts } from "../../src/server/provider-accounts.js";
import {
  compareSemver,
  createProviderUpdater,
  parseAntigravityManifest,
  parseSha256Sums,
} from "../../src/server/provider-updates.js";
import { Store } from "../../src/server/store.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("leaves Homebrew symlinks and user wrappers alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "wb-owned-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const real = join(root, "Cellar", "agy", "bin", "agy");
  mkdirSync(join(real, ".."), { recursive: true });
  writeFileSync(real, "brew");
  const agy = join(root, "agy");
  symlinkSync(real, agy);
  const runCommand = vi.fn(async () => ({ stdout: "", stderr: "" }));
  const updater = createProviderUpdater({
    resolveBinary: async (bin) => (bin === "agy" ? agy : "/home/test/.local/bin/claude"),
    runCommand,
  });
  for (const harness of ["antigravity", "claude-code"] as const) {
    expect((await updater.inspect(harness, undefined)).canUpdate).toBe(false);
    await expect(updater.update(harness, "1.0.0")).rejects.toThrow("unavailable");
  }
  expect(runCommand).not.toHaveBeenCalled();
});

it("checks the standalone Codex channel and lets Codex maintain its own installation", async () => {
  const binary = "/home/test/.codex/packages/standalone/releases/0.172.0-linux/bin/codex";
  const runCommand = vi.fn(async () => ({ stderr: "", stdout: "codex-cli 0.173.0" }));
  const fetchImpl = vi.fn(async (_input: string | URL | Request) =>
    Response.json({ tag_name: "rust-v0.173.0" }),
  );
  const updater = createProviderUpdater({
    resolveBinary: async () => binary,
    runCommand,
    fetchImpl,
  });
  expect(await updater.inspect("codex", "0.172.0")).toMatchObject({
    canUpdate: true,
    latestVersion: "0.173.0",
  });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://releases.openai.com/codex/channels/latest");
  await updater.update("codex", "0.172.0");
  expect(runCommand).toHaveBeenCalledWith(binary, ["update"], { codexHome: "/home/test/.codex" });
});

function setupAntigravityInstall(root: string) {
  const oldBin = join(root, "runtime", "antigravity-v1.5.16", "antigravity");
  mkdirSync(join(oldBin, ".."), { recursive: true });
  writeFileSync(oldBin, "old-agy");
  const link = join(root, "bin", "agy");
  mkdirSync(join(link, ".."), { recursive: true });
  symlinkSync(oldBin, link);
  return { oldBin, link };
}

function setupCodexInstall(root: string) {
  const oldBin = join(
    root,
    "runtime",
    "codex",
    "releases",
    "0.172.0-x86_64-unknown-linux-musl",
    "bin",
    "codex",
  );
  mkdirSync(join(oldBin, ".."), { recursive: true });
  writeFileSync(oldBin, "old-codex");
  const link = join(root, "bin", "codex");
  mkdirSync(join(link, ".."), { recursive: true });
  symlinkSync(oldBin, link);
  return { oldBin, link };
}

describe("provider CLI updates", () => {
  it("compares semver and validates Antigravity manifests and SHA-256 sums", () => {
    expect(compareSemver("1.5.16", "1.5.17")).toBe(-1);
    expect(compareSemver("2.1.332", "2.1.332")).toBe(0);
    expect(compareSemver("0.173.0", "0.172.0")).toBe(1);

    const sha512 = "a".repeat(128);
    expect(
      parseAntigravityManifest(
        {
          version: "1.5.20",
          url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz",
          sha512,
        },
        "linux",
        "x64",
      ),
    ).toEqual({
      version: "1.5.20",
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz",
      sha512,
    });
    expect(
      parseAntigravityManifest(
        {
          version: "1.5.20",
          url: "https://evil.example/cli.tar.gz",
          sha512,
        },
        "linux",
        "x64",
      ),
    ).toBeNull();

    const sums = parseSha256Sums(
      `${"b".repeat(64)}  codex-package-x86_64-unknown-linux-musl.tar.gz\n`,
    );
    expect(sums.get("codex-package-x86_64-unknown-linux-musl.tar.gz")).toBe("b".repeat(64));
  });

  it("checks latest versions and lets household admins update provider CLIs via API", async () => {
    let claudeVersion = "2.1.330";
    const invalidateModels = vi.fn();
    const claudeDriver: HarnessDriver = {
      id: "claude-code",
      displayName: "Claude Code",
      capabilities: {
        nativeSteering: false,
        resumable: true,
        supportsMcp: true,
        supportsImages: true,
        supportsReasoning: true,
        supportsSpeed: true,
      },
      probe: async () => ({ available: true, version: claudeVersion }),
      listModels: async () => [],
      invalidateModels,
      openSession: async () => {
        throw new Error("unused");
      },
    };
    const runCommand = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === "update") claudeVersion = "2.1.335";
      return { stdout: `${claudeVersion} (Claude Code)\n`, stderr: "" };
    });
    const fetchMock = vi.fn(async () => new Response("2.1.335\n", { status: 200 }));
    const updater = createProviderUpdater({
      fetchImpl: fetchMock as unknown as typeof fetch,
      resolveBinary: async (bin) =>
        bin === "claude" ? "/home/test/.local/share/claude/versions/2.1.330" : undefined,
      runCommand,
    });

    const origin = "https://app.example.invalid";
    const dir = mkdtempSync(join(tmpdir(), "wb-prov-upd-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
      INTEGRATION_ADMINS: "one@example.invalid",
    });
    const store = new Store(":memory:");
    const service = createProviderAccounts({
      store,
      drivers: { "claude-code": claudeDriver },
      workspaceRoot: join(dir, "ws"),
      updater,
    });
    const runtime = fakeRuntime({ listBots: async () => [], close: async () => {} });
    const { app } = await createApp(config, runtime, {
      store,
      background: false,
      providerAccounts: service,
    });
    cleanups.push(() => app.close());

    const admin = signIn(store, origin, "one");
    const member = signIn(store, origin, "two");

    const overviewRes = await app.inject({
      method: "GET",
      url: "/api/provider-accounts",
      headers: { cookie: admin.cookie },
    });
    expect(overviewRes.statusCode).toBe(200);
    const overview = overviewRes.json();
    expect(overview.methods[0].cliVersion).toBe("2.1.330");
    expect(overview.methods[0].update).toMatchObject({
      latestVersion: "2.1.335",
      updateAvailable: true,
      canUpdate: true,
    });

    // Non-admins are rejected with 403.
    const forbiddenRes = await app.inject({
      method: "POST",
      url: "/api/provider-accounts/providers/claude-code/update",
      headers: member,
    });
    expect(forbiddenRes.statusCode).toBe(403);

    // Admins can trigger the update and invalidate caches.
    const updateRes = await app.inject({
      method: "POST",
      url: "/api/provider-accounts/providers/claude-code/update",
      headers: admin,
    });
    expect(updateRes.statusCode).toBe(200);
    const updated = updateRes.json();
    expect(updated.message).toContain("2.1.335");
    expect(updated.method.cliVersion).toBe("2.1.335");
    expect(updated.method.update.updateAvailable).toBe(false);
    expect(invalidateModels).toHaveBeenCalled();
  });

  // npm 12 skips install scripts it was not told to allow, exits 0, and leaves `claude` unable to start.
  const claudeAt = (prefix: string) =>
    createProviderUpdater({
      resolveBinary: async () => `${prefix}/node_modules/@anthropic-ai/claude-code/bin/claude.exe`,
      runCommand: run,
      fetchImpl: async () => new Response("2.2.0"),
    });
  const run = vi.fn(async (_command: string, _args: string[]) => ({
    stdout: "2.2.0 (Claude Code)",
    stderr: "",
  }));
  const installs = () => run.mock.calls.filter(([command]) => command === "npm").map((c) => c[1]);

  it("lets only Claude Code run its install script in a global npm install", async () => {
    run.mockClear();
    const updater = claudeAt("/usr/lib");
    await updater.update("claude-code", "2.1.0");
    expect(installs()).toEqual([
      [
        "install",
        "-g",
        "--allow-scripts=@anthropic-ai/claude-code",
        "@anthropic-ai/claude-code@latest",
      ],
    ]);
    expect((await updater.inspect("claude-code", "2.1.0")).manualCommand).toBe(
      "npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@latest",
    );
  });

  it("allows it in the package.json of a prefix install, where npm refuses the flag", async () => {
    run.mockClear();
    const prefix = mkdtempSync(join(tmpdir(), "wb-claude-prefix-"));
    cleanups.push(() => rmSync(prefix, { recursive: true, force: true }));
    writeFileSync(
      join(prefix, "package.json"),
      JSON.stringify({ name: "runtime", allowScripts: { sharp: true } }),
    );
    const updater = claudeAt(prefix);
    await updater.update("claude-code", "2.1.0");
    expect(installs()).toEqual([
      ["install", "--prefix", prefix, "@anthropic-ai/claude-code@latest"],
    ]);
    expect(JSON.parse(readFileSync(join(prefix, "package.json"), "utf8"))).toEqual({
      name: "runtime",
      allowScripts: { sharp: true, "@anthropic-ai/claude-code": true },
    });
    expect((await updater.inspect("claude-code", "2.1.0")).manualCommand).toBe(
      `npm pkg set "allowScripts.@anthropic-ai/claude-code=true" --json --prefix ${prefix} && ` +
        `npm install --prefix ${prefix} @anthropic-ai/claude-code@latest`,
    );

    rmSync(join(prefix, "package.json"));
    await updater.update("claude-code", "2.1.0");
    expect(JSON.parse(readFileSync(join(prefix, "package.json"), "utf8"))).toEqual({
      allowScripts: { "@anthropic-ai/claude-code": true },
    });
  });

  const urlOf = (input: string | URL | Request): string =>
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

  function makeTarball(root: string, entries: Record<string, string>): Buffer {
    const src = mkdtempSync(join(root, "tar-src-"));
    const names: string[] = [];
    for (const [relPath, content] of Object.entries(entries)) {
      const full = join(src, relPath);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
      names.push(relPath);
    }
    const out = join(root, `archive-${Math.random().toString(36).slice(2)}.tar.gz`);
    execFileSync("tar", ["-czf", out, "-C", src, ...names]);
    return readFileSync(out);
  }

  it("verifies checksums and non-empty bodies before unpacking downloaded provider archives", async () => {
    const root = mkdtempSync(join(tmpdir(), "wb-prov-dl-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const agyArchive = makeTarball(root, { antigravity: "new-agy-binary" });
    const agySha512 = createHash("sha512").update(agyArchive).digest("hex");
    const agyUrl =
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz";

    const codexArchive = makeTarball(root, { "bin/codex": "new-codex-binary" });
    const codexSha256 = createHash("sha256").update(codexArchive).digest("hex");
    const codexFile = "codex-package-x86_64-unknown-linux-musl.tar.gz";
    const codexReleaseBase = "https://github.com/openai/codex/releases/download/rust-v0.173.0";

    const makeRun = (versionText: string) =>
      vi.fn(async (command: string, args: string[]) => {
        if (command === "tar") {
          execFileSync("tar", args);
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "--version") return { stdout: versionText, stderr: "" };
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      });

    // 1. Wrong SHA-512 for Antigravity
    {
      const { oldBin, link } = setupAntigravityInstall(join(root, "agy-bad-hash"));
      const runCommand = makeRun("1.5.20\n");
      const updater = createProviderUpdater({
        platform: "linux",
        arch: "x64",
        resolveBinary: async (bin) => (bin === "agy" ? link : undefined),
        runCommand,
        fetchImpl: async (input: string | URL | Request) => {
          const url = urlOf(input);
          if (url.endsWith("/linux_amd64.json")) {
            return Response.json({ version: "1.5.20", url: agyUrl, sha512: "f".repeat(128) });
          }
          if (url === agyUrl) return new Response(new Uint8Array(agyArchive), { status: 200 });
          throw new Error(`unexpected url: ${url}`);
        },
      });

      await expect(updater.update("antigravity", "1.5.16")).rejects.toThrow(/checksum/i);
      expect(runCommand.mock.calls.some(([cmd]) => cmd === "tar")).toBe(false);
      expect(readlinkSync(link)).toBe(oldBin);
      expect((await updater.inspect("antigravity", "1.5.16")).state).toBe("failed");
    }

    // 2. Wrong SHA-256 for Codex
    {
      const { oldBin, link } = setupCodexInstall(join(root, "codex-bad-hash"));
      const runCommand = makeRun("codex-cli 0.173.0\n");
      const updater = createProviderUpdater({
        platform: "linux",
        arch: "x64",
        resolveBinary: async (bin) => (bin === "codex" ? link : undefined),
        runCommand,
        fetchImpl: async (input: string | URL | Request) => {
          const url = urlOf(input);
          if (url === "https://registry.npmjs.org/@openai/codex/latest") {
            return Response.json({ version: "0.173.0" });
          }
          if (url === `${codexReleaseBase}/codex-package_SHA256SUMS`) {
            return new Response(`${"e".repeat(64)}  ${codexFile}\n`, { status: 200 });
          }
          if (url === `${codexReleaseBase}/${codexFile}`) {
            return new Response(new Uint8Array(codexArchive), { status: 200 });
          }
          throw new Error(`unexpected url: ${url}`);
        },
      });

      await expect(updater.update("codex", "0.172.0")).rejects.toThrow(/checksum/i);
      expect(runCommand.mock.calls.some(([cmd]) => cmd === "tar")).toBe(false);
      expect(readlinkSync(link)).toBe(oldBin);
      expect((await updater.inspect("codex", "0.172.0")).state).toBe("failed");
    }

    // 3. Empty body even when the checksum matches the empty digest
    {
      const { oldBin, link } = setupAntigravityInstall(join(root, "agy-empty"));
      const emptySha512 = createHash("sha512").update(new Uint8Array()).digest("hex");
      const runCommand = makeRun("1.5.20\n");
      const updater = createProviderUpdater({
        platform: "linux",
        arch: "x64",
        resolveBinary: async (bin) => (bin === "agy" ? link : undefined),
        runCommand,
        fetchImpl: async (input: string | URL | Request) => {
          const url = urlOf(input);
          if (url.endsWith("/linux_amd64.json")) {
            return Response.json({ version: "1.5.20", url: agyUrl, sha512: emptySha512 });
          }
          if (url === agyUrl) return new Response(new Uint8Array(), { status: 200 });
          throw new Error(`unexpected url: ${url}`);
        },
      });

      await expect(updater.update("antigravity", "1.5.16")).rejects.toThrow(/size/i);
      expect(runCommand.mock.calls.some(([cmd]) => cmd === "tar")).toBe(false);
      expect(readlinkSync(link)).toBe(oldBin);
      expect((await updater.inspect("antigravity", "1.5.16")).state).toBe("failed");
    }

    // 4. Valid Antigravity archive unpacks and swaps symlink
    {
      const caseRoot = join(root, "agy-good");
      const { link } = setupAntigravityInstall(caseRoot);
      const runCommand = makeRun("1.5.20\n");
      const requested: string[] = [];
      const updater = createProviderUpdater({
        platform: "linux",
        arch: "x64",
        resolveBinary: async (bin) => (bin === "agy" ? link : undefined),
        runCommand,
        fetchImpl: async (input: string | URL | Request) => {
          const url = urlOf(input);
          requested.push(url);
          if (
            url ===
            "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json"
          ) {
            return Response.json({ version: "1.5.20", url: agyUrl, sha512: agySha512 });
          }
          if (url === agyUrl) return new Response(new Uint8Array(agyArchive), { status: 200 });
          throw new Error(`unexpected url: ${url}`);
        },
      });

      const res = await updater.update("antigravity", "1.5.16");
      const expectedBin = join(caseRoot, "runtime", "antigravity-v1.5.20", "antigravity");
      expect(res).toEqual({
        ok: true,
        version: "1.5.20",
        message: "Updated Antigravity to 1.5.20.",
      });
      expect(requested).toEqual([
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json",
        agyUrl,
      ]);
      expect(runCommand.mock.calls.some(([cmd]) => cmd === "tar")).toBe(true);
      expect(readlinkSync(link)).toBe(expectedBin);
      expect(readFileSync(expectedBin, "utf8")).toBe("new-agy-binary");
      expect((await updater.inspect("antigravity", "1.5.20")).state).toBe("succeeded");
    }

    // 5. Valid Codex standalone archive unpacks and swaps symlink
    {
      const caseRoot = join(root, "codex-good");
      const { link } = setupCodexInstall(caseRoot);
      const runCommand = makeRun("codex-cli 0.173.0\n");
      const requested: string[] = [];
      const updater = createProviderUpdater({
        platform: "linux",
        arch: "x64",
        resolveBinary: async (bin) => (bin === "codex" ? link : undefined),
        runCommand,
        fetchImpl: async (input: string | URL | Request) => {
          const url = urlOf(input);
          requested.push(url);
          if (url === "https://registry.npmjs.org/@openai/codex/latest") {
            return Response.json({ version: "0.173.0" });
          }
          if (url === `${codexReleaseBase}/codex-package_SHA256SUMS`) {
            return new Response(`${codexSha256}  ${codexFile}\n`, { status: 200 });
          }
          if (url === `${codexReleaseBase}/${codexFile}`) {
            return new Response(new Uint8Array(codexArchive), { status: 200 });
          }
          throw new Error(`unexpected url: ${url}`);
        },
      });

      const res = await updater.update("codex", "0.172.0");
      const expectedBin = join(
        caseRoot,
        "runtime",
        "codex",
        "releases",
        "0.173.0-x86_64-unknown-linux-musl",
        "bin",
        "codex",
      );
      expect(res).toEqual({
        ok: true,
        version: "0.173.0",
        message: "Updated Codex to 0.173.0.",
      });
      expect(requested).toEqual([
        "https://registry.npmjs.org/@openai/codex/latest",
        `${codexReleaseBase}/codex-package_SHA256SUMS`,
        `${codexReleaseBase}/${codexFile}`,
      ]);
      expect(runCommand.mock.calls.some(([cmd]) => cmd === "tar")).toBe(true);
      expect(readlinkSync(link)).toBe(expectedBin);
      expect(readFileSync(expectedBin, "utf8")).toBe("new-codex-binary");
      expect((await updater.inspect("codex", "0.173.0")).state).toBe("succeeded");
    }
  });

  function stalledBodyResponse(signal?: AbortSignal | null): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (signal?.aborted) {
          controller.error(signal.reason ?? new Error("aborted"));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => controller.error(signal.reason ?? new Error("aborted")),
          { once: true },
        );
      },
    });
    return new Response(stream, { status: 200 });
  }

  it("times out stalled version check and download bodies so later updates can retry", async () => {
    const root = mkdtempSync(join(tmpdir(), "wb-prov-stall-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    // 1. Stalled version check body resolves inspect instead of hanging forever.
    const stalledInspect = createProviderUpdater({
      checkTimeoutMs: 40,
      resolveBinary: async (bin) =>
        bin === "claude" ? "/home/test/.local/share/claude/versions/2.1.330" : undefined,
      fetchImpl: async (_input: string | URL | Request, init?: RequestInit) =>
        stalledBodyResponse(init?.signal),
    });
    const inspectInfo = await stalledInspect.inspect("claude-code", "2.1.0");
    expect(inspectInfo.latestVersion).toBeUndefined();
    expect(inspectInfo.updateAvailable).toBe(false);

    // 2. Stalled archive download fails and clears in-flight state so a retry succeeds.
    const { oldBin, link } = setupAntigravityInstall(root);
    const archive = makeTarball(root, { antigravity: "recovered-agy" });
    const sha512 = createHash("sha512").update(archive).digest("hex");
    const agyUrl =
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz";

    let downloadAttempts = 0;
    const runCommand = vi.fn(async (command: string, args: string[]) => {
      if (command === "tar") {
        execFileSync("tar", args);
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "--version") return { stdout: "1.5.20\n", stderr: "" };
      throw new Error(`unexpected command: ${command}`);
    });
    const updater = createProviderUpdater({
      platform: "linux",
      arch: "x64",
      checkTimeoutMs: 200,
      updateTimeoutMs: 50,
      resolveBinary: async (bin) => (bin === "agy" ? link : undefined),
      runCommand,
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const url = urlOf(input);
        if (url.endsWith("/linux_amd64.json")) {
          return Response.json({ version: "1.5.20", url: agyUrl, sha512 });
        }
        if (url === agyUrl) {
          downloadAttempts += 1;
          if (downloadAttempts === 1) return stalledBodyResponse(init?.signal);
          return new Response(new Uint8Array(archive), { status: 200 });
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });

    await expect(updater.update("antigravity", "1.5.16")).rejects.toThrow(/timed out/i);
    expect(downloadAttempts).toBe(1);
    expect(readlinkSync(link)).toBe(oldBin);
    expect((await updater.inspect("antigravity", "1.5.16")).state).toBe("failed");

    const retry = await updater.update("antigravity", "1.5.16");
    expect(downloadAttempts).toBe(2);
    expect(retry).toEqual({
      ok: true,
      version: "1.5.20",
      message: "Updated Antigravity to 1.5.20.",
    });
    expect((await updater.inspect("antigravity", "1.5.20")).state).toBe("succeeded");
  }, 2_000);

  it("aborts oversized archive downloads early without reading the whole stream", async () => {
    const root = mkdtempSync(join(tmpdir(), "wb-prov-oversize-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { oldBin, link } = setupAntigravityInstall(root);
    const agyUrl =
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz";

    let chunksProduced = 0;
    const totalChunks = 20;
    const runCommand = vi.fn(async (_command: string, _args: string[]) => ({
      stdout: "",
      stderr: "",
    }));
    const updater = createProviderUpdater({
      platform: "linux",
      arch: "x64",
      maxDownloadBytes: 1024,
      resolveBinary: async (bin) => (bin === "agy" ? link : undefined),
      runCommand,
      fetchImpl: async (input: string | URL | Request) => {
        const url = urlOf(input);
        if (url.endsWith("/linux_amd64.json")) {
          return Response.json({ version: "1.5.20", url: agyUrl, sha512: "a".repeat(128) });
        }
        if (url === agyUrl) {
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (chunksProduced >= totalChunks) {
                controller.close();
                return;
              }
              chunksProduced += 1;
              controller.enqueue(new Uint8Array(512));
            },
          });
          return new Response(stream, { status: 200 });
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });

    await expect(updater.update("antigravity", "1.5.16")).rejects.toThrow(/size/i);
    expect(chunksProduced).toBeLessThan(totalChunks);
    expect(runCommand.mock.calls.some(([cmd]) => cmd === "tar")).toBe(false);
    expect(readlinkSync(link)).toBe(oldBin);
    expect((await updater.inspect("antigravity", "1.5.16")).state).toBe("failed");
  });

  it("keeps the previous latest version on failed checks and retries after a short delay", async () => {
    let clock = 1_000_000;
    const responses = [
      () => new Response("2.1.335\n", { status: 200 }),
      () => new Response("unavailable", { status: 503 }),
      () => new Response("2.1.340\n", { status: 200 }),
    ];
    let fetches = 0;
    const updater = createProviderUpdater({
      now: () => clock,
      resolveBinary: async (bin) =>
        bin === "claude" ? "/home/test/.local/share/claude/versions/2.1.330" : undefined,
      fetchImpl: async () => {
        const next = responses[fetches];
        fetches += 1;
        if (!next) throw new Error("unexpected extra fetch");
        return next();
      },
    });

    const first = await updater.inspect("claude-code", "2.1.330");
    expect(first.latestVersion).toBe("2.1.335");
    expect(first.updateAvailable).toBe(true);
    expect(fetches).toBe(1);

    // After cache expiry, a 503 keeps the known version instead of clearing it.
    clock += 16 * 60_000;
    const duringOutage = await updater.inspect("claude-code", "2.1.330");
    expect(duringOutage.latestVersion).toBe("2.1.335");
    expect(duringOutage.updateAvailable).toBe(true);
    expect(fetches).toBe(2);

    // Within the short retry delay, no extra request is sent.
    clock += 30_000;
    const throttled = await updater.inspect("claude-code", "2.1.330");
    expect(throttled.latestVersion).toBe("2.1.335");
    expect(fetches).toBe(2);

    // Once the short retry delay elapses (far sooner than 15 minutes), it checks again.
    clock += 31_000;
    const recovered = await updater.inspect("claude-code", "2.1.330");
    expect(recovered.latestVersion).toBe("2.1.340");
    expect(recovered.updateAvailable).toBe(true);
    expect(fetches).toBe(3);

    // When there was no previous version, a failed check also retries after the short delay.
    let missClock = 2_000_000;
    let missFetches = 0;
    const coldUpdater = createProviderUpdater({
      now: () => missClock,
      resolveBinary: async (bin) =>
        bin === "claude" ? "/home/test/.local/share/claude/versions/2.1.330" : undefined,
      fetchImpl: async () => {
        missFetches += 1;
        return missFetches === 1
          ? new Response("unavailable", { status: 503 })
          : new Response("2.1.335\n", { status: 200 });
      },
    });

    expect((await coldUpdater.inspect("claude-code", "2.1.330")).latestVersion).toBeUndefined();
    expect(missFetches).toBe(1);

    missClock += 30_000;
    expect((await coldUpdater.inspect("claude-code", "2.1.330")).latestVersion).toBeUndefined();
    expect(missFetches).toBe(1);

    missClock += 31_000;
    expect((await coldUpdater.inspect("claude-code", "2.1.330")).latestVersion).toBe("2.1.335");
    expect(missFetches).toBe(2);
  });

  it("pins outgoing requests and npm update commands for Codex and Pi", async () => {
    const requests: {
      url: string;
      method?: string;
      headers?: HeadersInit;
      body?: BodyInit | null;
    }[] = [];
    const runCommand = vi.fn(async (_command: string, _args: string[]) => ({
      stdout: "0.173.0\n",
      stderr: "",
    }));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = urlOf(input);
      requests.push({
        url,
        ...(init?.method !== undefined ? { method: init.method } : {}),
        ...(init?.headers !== undefined ? { headers: init.headers } : {}),
        ...(init?.body !== undefined ? { body: init.body } : {}),
      });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (url === "https://registry.npmjs.org/@openai/codex/latest") {
        return Response.json({ version: "0.173.0" });
      }
      if (url === "https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest") {
        return Response.json({ version: "1.4.0" });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    const prefixUpdater = createProviderUpdater({
      fetchImpl,
      runCommand,
      resolveBinary: async (bin) => {
        if (bin === "codex") return "/opt/runtime/node_modules/@openai/codex/bin/codex.js";
        if (bin === "pi")
          return "/opt/runtime/node_modules/@earendil-works/pi-coding-agent/bin/pi.js";
        return undefined;
      },
    });

    const codexInspect = await prefixUpdater.inspect("codex", "0.172.0");
    expect(codexInspect).toMatchObject({
      latestVersion: "0.173.0",
      updateAvailable: true,
      canUpdate: true,
      manualCommand: "npm install --prefix /opt/runtime @openai/codex@latest",
    });
    const piInspect = await prefixUpdater.inspect("pi", "1.3.0");
    expect(piInspect).toMatchObject({
      latestVersion: "1.4.0",
      updateAvailable: true,
      canUpdate: true,
      manualCommand:
        "npm install --prefix /opt/runtime --ignore-scripts @earendil-works/pi-coding-agent@latest",
    });

    expect(requests).toEqual([
      {
        url: "https://registry.npmjs.org/@openai/codex/latest",
        method: undefined,
        headers: undefined,
        body: undefined,
      },
      {
        url: "https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest",
        method: undefined,
        headers: undefined,
        body: undefined,
      },
    ]);

    const codexRes = await prefixUpdater.update("codex", "0.172.0");
    expect(codexRes).toEqual({
      ok: true,
      version: "0.173.0",
      message: "Updated Codex to 0.173.0.",
    });
    const piRes = await prefixUpdater.update("pi", "1.3.0");
    expect(piRes).toEqual({
      ok: true,
      version: "0.173.0",
      message: "Updated Pi to 0.173.0.",
    });

    expect(runCommand.mock.calls.filter(([cmd]) => cmd === "npm").map(([, args]) => args)).toEqual([
      ["install", "--prefix", "/opt/runtime", "@openai/codex@latest"],
      [
        "install",
        "--prefix",
        "/opt/runtime",
        "--ignore-scripts",
        "@earendil-works/pi-coding-agent@latest",
      ],
    ]);

    runCommand.mockClear();
    const globalUpdater = createProviderUpdater({
      fetchImpl,
      runCommand,
      resolveBinary: async (bin) => {
        if (bin === "codex") return "/usr/lib/node_modules/@openai/codex/bin/codex.js";
        if (bin === "pi") return "/usr/lib/node_modules/@earendil-works/pi-coding-agent/bin/pi.js";
        return undefined;
      },
    });
    expect((await globalUpdater.inspect("codex", "0.172.0")).manualCommand).toBe(
      "npm install -g @openai/codex@latest",
    );
    expect((await globalUpdater.inspect("pi", "1.3.0")).manualCommand).toBe(
      "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest",
    );
    await globalUpdater.update("codex", "0.172.0");
    await globalUpdater.update("pi", "1.3.0");
    expect(runCommand.mock.calls.filter(([cmd]) => cmd === "npm").map(([, args]) => args)).toEqual([
      ["install", "-g", "@openai/codex@latest"],
      ["install", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent@latest"],
    ]);
  });
});

it("uses the configured stable Claude channel for a native install", async () => {
  const config = mkdtempSync(join(tmpdir(), "wb-claude-channel-"));
  cleanups.push(() => rmSync(config, { recursive: true, force: true }));
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  try {
    writeFileSync(join(config, "settings.json"), JSON.stringify({ autoUpdatesChannel: "stable" }));
    const fetchImpl = vi.fn(async (_input: string | Request | URL) => new Response("2.1.353"));
    const updater = createProviderUpdater({
      resolveBinary: async () => "/home/test/.local/share/claude/versions/2.1.353",
      fetchImpl,
    });
    expect(await updater.inspect("claude-code", "2.1.353")).toMatchObject({
      updateAvailable: false,
      canUpdate: true,
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      "https://downloads.claude.ai/claude-code-releases/stable",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["antigravity", "opencode"] as const)(
  "uses %s self-update for its writable native binary but leaves scripts alone",
  async (harness) => {
    const home = mkdtempSync(join(tmpdir(), "wb-native-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    vi.stubEnv("HOME", home);
    try {
      const agy = harness === "antigravity";
      const binary = join(home, agy ? ".local/bin/agy" : ".opencode/bin/opencode");
      mkdirSync(join(binary, ".."), { recursive: true });
      writeFileSync(binary, "#!/bin/sh\n", { mode: 0o755 });
      const runCommand = vi.fn(async () => ({ stdout: agy ? "1.5.20" : "2.7.0", stderr: "" }));
      const updater = createProviderUpdater({
        resolveBinary: async () => binary,
        runCommand,
        platform: "linux",
        arch: "x64",
        fetchImpl: async () =>
          Response.json(
            agy
              ? {
                  version: "1.5.20",
                  sha512: "a".repeat(128),
                  url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-12345/linux-x64/cli_linux_x64.tar.gz",
                }
              : { version: "2.7.0" },
          ),
      });
      const version = agy ? "1.5.19" : "2.6.0";
      expect((await updater.inspect(harness, version)).canUpdate).toBe(false);
      writeFileSync(binary, Buffer.from("7f454c46", "hex"));
      await updater.update(harness, version);
      expect(runCommand).toHaveBeenCalledWith(
        binary,
        agy ? ["update"] : ["upgrade", "2.7.0", "--method", "curl"],
      );
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
