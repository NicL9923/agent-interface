import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// Operator tooling uses Node's built-in modules and has no TypeScript build step.
import {
  all,
  appleApi,
  AppleNotReady,
  distribute,
  identifiers,
  requireReadyBuild,
  runPrivate,
  untilReady,
  // @ts-expect-error Plain JavaScript operator module.
} from "../../.agents/tools/apple-api.mjs";

import {
  repositoryRelease,
  requireFullIosValidation,
  requireRepositoryRelease,
  validateCommand,
  // @ts-expect-error Plain JavaScript operator module.
} from "../../.agents/tools/ios-release-gate.mjs";
import {
  checkProjectSync,
  renderProject,
  writeProject,
  // @ts-expect-error Plain JavaScript generator module.
} from "../../ios/tools/generate-project.mjs";

const root = resolve(__dirname, "../..");
const ready = () => ({
  id: "build-42",
  attributes: { version: "42", processingState: "VALID", expired: false },
  marketingVersion: "1.0",
  relationships: { app: { data: { id: "wildbots" } }, preReleaseVersion: { data: { id: "v1" } } },
});
const household = ["one@example.test", "two@example.test"];

describe("iOS publishing fences", () => {
  it("retries a transient read failure but never repeats an uncertain mutation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "wildbots-api-key-"));
    try {
      const keyFile = join(directory, "test.p8");
      writeFileSync(
        keyFile,
        generateKeyPairSync("ec", {
          namedCurve: "P-256",
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
          publicKeyEncoding: { type: "spki", format: "pem" },
        }).privateKey,
        { mode: 0o600 },
      );
      const reply = (status: number) => ({
        ok: status === 200,
        status,
        text: async () =>
          JSON.stringify(
            status === 200 ? { data: [] } : { errors: [{ code: "UNEXPECTED_ERROR" }] },
          ),
      });
      const transport = vi
        .fn()
        .mockResolvedValueOnce(reply(500))
        .mockRejectedValueOnce(new Error("connection reset"))
        .mockResolvedValueOnce(reply(200));
      const api = appleApi({ keyId: "test", issuerId: "test", keyFile }, transport);
      // Each of the two retries waits 2 s, which a virtual clock skips.
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const read = expect(api("GET", "/apps")).resolves.toEqual({ data: [] });
      await vi.advanceTimersByTimeAsync(4000);
      await read;
      expect(transport).toHaveBeenCalledTimes(3);
      transport.mockReset().mockResolvedValue(reply(500));
      await expect(api("POST", "/profiles", { data: {} })).rejects.toThrow("HTTP 500");
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true });
    }
  });
  it("does not echo signing credentials when a subprocess fails", () => {
    try {
      runPrivate(process.execPath, [
        "-e",
        "console.error(process.argv[1]); process.exit(1)",
        "private-signing-password",
      ]);
      throw new Error("Expected subprocess failure");
    } catch (error) {
      expect((error as Error).message).toContain("failed (exit 1)");
      expect((error as Error).message).not.toContain("private-signing-password");
    }
  });
  it("rejects a different app, marketing version, build, and unfinished or expired builds", () => {
    expect(() => requireReadyBuild(ready(), "1.0", 42, "wildbots")).not.toThrow();
    const invalidBuilds: [Record<string, unknown>, string][] = [
      [{ marketingVersion: "2.0" }, "Build belongs to a different marketing version"],
      [
        { relationships: { app: { data: { id: "steadlog" } } } },
        "Build belongs to a different app",
      ],
      ...[{ version: "43" }, { processingState: "PROCESSING" }, { expired: true }].map(
        (attributes): [Record<string, unknown>, string] => [
          { attributes: { ...ready().attributes, ...attributes } },
          "The exact uploaded build is not valid and unexpired",
        ],
      ),
    ];
    for (const [change, expectedError] of invalidBuilds)
      expect(() => requireReadyBuild({ ...ready(), ...change }, "1.0", 42, "wildbots")).toThrow(
        expectedError,
      );
  });

  it("does not forward a bearer token through unexpected pagination links", async () => {
    const api = vi
      .fn()
      .mockResolvedValue({ data: [], links: { next: "https://example.com/v1/apps" } });
    await expect(all(api, "/apps")).rejects.toThrow("pagination URL");
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("only emits an announcement after exact group membership and installable state are confirmed", async () => {
    let state = "MISSING_EXPORT_COMPLIANCE";
    let member = false;
    let hasTesters = false;
    const api = vi.fn(async (method: string, route: string) => {
      if (route.startsWith("/apps?"))
        return { data: [{ id: "wildbots", attributes: { bundleId: "dev.agentinterface.ios" } }] };
      if (route.startsWith("/builds?"))
        return {
          data: [ready()],
          included: [{ id: "v1", type: "preReleaseVersions", attributes: { version: "1.0" } }],
        };
      if (route.includes("/wildbots/betaGroups"))
        return {
          data: [
            {
              id: "household",
              attributes: { name: "Household", isInternalGroup: true, hasAccessToAllBuilds: false },
            },
          ],
        };
      if (route.includes("/relationships/builds")) {
        member = true;
        return {};
      }
      if (route.includes("/household/builds")) return { data: member ? [{ id: "build-42" }] : [] };
      if (route === "/betaTesters?filter[betaGroups]=household&limit=200")
        return {
          data: hasTesters ? household.map((email) => ({ id: email, attributes: { email } })) : [],
        };
      if (route.endsWith("/buildBetaDetail"))
        return { data: { attributes: { internalBuildState: state } } };
      throw new Error(`Unexpected ${method} ${route}`);
    });
    await expect(distribute(api, 42, "1.0", household)).rejects.toThrow("exactly the two");
    hasTesters = true;
    await expect(distribute(api, 42, "1.0", household)).rejects.toThrow("not ready");
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
    state = "IN_BETA_TESTING";
    const receipt = await distribute(api, 42, "1.0", household);
    expect(receipt).toMatchObject({
      appId: "wildbots",
      buildId: "build-42",
      groupId: "household",
      announcement: { IOS_APP_LATEST_BUILD: "42" },
    });
    expect(
      api.mock.calls.filter(
        ([method, route]) => method === "POST" && route.includes("relationships/builds"),
      ),
    ).toHaveLength(1);
  });

  it("does not create a group when the selected build is still processing", async () => {
    const api = vi.fn(async (_method: string, route: string) =>
      route.startsWith("/apps?")
        ? { data: [{ id: "wildbots", attributes: { bundleId: "dev.agentinterface.ios" } }] }
        : { data: [] },
    );
    await expect(distribute(api, 42, "1.0", household)).rejects.toThrow(AppleNotReady);
    await expect(distribute(api, 42, "1.0", household)).rejects.toThrow("has not listed build 42");
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("stops at once when the build number belongs to another marketing version", async () => {
    const api = vi.fn(async (_method: string, route: string) =>
      route.startsWith("/apps?")
        ? { data: [{ id: "wildbots", attributes: { bundleId: "dev.agentinterface.ios" } }] }
        : {
            data: [ready()],
            included: [{ id: "v1", type: "preReleaseVersions", attributes: { version: "1.1" } }],
          },
    );
    const refusal = await distribute(api, 42, "1.0", household).catch((error: Error) => error);
    expect(refusal).not.toBeInstanceOf(AppleNotReady);
    expect(refusal.message).toContain("belongs to marketing version 1.1, not 1.0");
  });

  it("waits only while Apple is processing, and gives up at the deadline", async () => {
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
    });
    const options = { sleep, now: () => clock, minutes: 3 };
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls < 3) throw new AppleNotReady("Apple is still processing build 42.");
      return "distributed";
    };
    await expect(untilReady(flaky, options)).resolves.toBe("distributed");
    expect(sleep).toHaveBeenCalledTimes(2);
    await expect(
      untilReady(async () => {
        throw new AppleNotReady("Apple is still processing build 42.");
      }, options),
    ).rejects.toThrow("Run distribute again later");
    await expect(
      untilReady(async () => {
        throw new Error("exactly the two testers");
      }, options),
    ).rejects.toThrow("exactly the two");
    const once = vi.fn(async () => {
      throw new AppleNotReady("not yet");
    });
    await expect(untilReady(once, { ...options, wait: false })).rejects.toThrow(
      "Run distribute again later",
    );
    expect(once).toHaveBeenCalledTimes(1);
  });
});

// ios/version.json is the source of the shipped numbers, read by both the generator and the gate.
const versionJson = (version: string, build: string) =>
  JSON.stringify({ MARKETING_VERSION: version, CURRENT_PROJECT_VERSION: build }, null, 2) + "\n";
const repoFiles =
  (version = "1.0", build = "27") =>
  (_path: string) =>
    versionJson(version, build);

describe("iOS archive gate: the repository decides the release", () => {
  it("reads the version and build ios/version.json holds, so a malformed edit fails here and not at release time", () => {
    const release = repositoryRelease(root);
    expect(release.version).toMatch(/^\d+\.\d+/);
    expect(Number.isInteger(release.build) && release.build > 0).toBe(true);
  });

  it("refuses a build number that is higher or lower than the repository holds, and says which file to change", () => {
    expect(requireRepositoryRelease(root, "1.0", 27, repoFiles())).toEqual({
      version: "1.0",
      build: 27,
    });
    for (const typed of [28, 26]) {
      expect(() => requireRepositoryRelease(root, "1.0", typed, repoFiles())).toThrow(
        `BUILD ${typed} does not match CURRENT_PROJECT_VERSION 27 in ios/version.json`,
      );
    }
  });

  it("refuses a version the repository does not hold", () => {
    expect(() => requireRepositoryRelease(root, "1.1", 27, repoFiles())).toThrow(
      "VERSION 1.1 does not match MARKETING_VERSION 1.0",
    );
  });

  it("refuses an unreadable ios/version.json rather than guessing", () => {
    for (const text of [
      "not json",
      JSON.stringify({ MARKETING_VERSION: "1.0" }),
      JSON.stringify({ CURRENT_PROJECT_VERSION: "27" }),
      versionJson("1.0", "twenty-seven"),
      versionJson("1.0", "0"),
    ]) {
      expect(() => repositoryRelease(root, () => text)).toThrow(
        "no readable MARKETING_VERSION and CURRENT_PROJECT_VERSION",
      );
    }
  });

  it("refuses archiving when Xcode project files are out of sync with generate-project.mjs", () => {
    expect(() =>
      requireRepositoryRelease(root, "1.0", 27, repoFiles(), () => ({
        ok: false,
        staleFiles: ["ios/AgentInterface.xcodeproj/project.pbxproj"],
      })),
    ).toThrow(
      /out of sync[\s\S]*ios\/AgentInterface\.xcodeproj\/project\.pbxproj[\s\S]*Run: node ios\/tools\/generate-project\.mjs/,
    );
  });
});

describe("Xcode project sync guard", () => {
  it("matches the checked-in ios/AgentInterface.xcodeproj and shared schemes byte-for-byte", () => {
    const iosRoot = join(root, "ios");
    const rendered = renderProject(iosRoot);
    expect(readFileSync(join(iosRoot, "AgentInterface.xcodeproj/project.pbxproj"), "utf8")).toBe(
      rendered.pbxproj,
    );
    expect(
      readFileSync(
        join(iosRoot, "AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterface.xcscheme"),
        "utf8",
      ),
    ).toBe(rendered.appScheme);
    expect(
      readFileSync(
        join(
          iosRoot,
          "AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterfaceWatch.xcscheme",
        ),
        "utf8",
      ),
    ).toBe(rendered.watchScheme);
    expect(checkProjectSync(iosRoot)).toEqual({ ok: true, staleFiles: [] });
  });

  it("fails loudly when Swift files, project.pbxproj, or schemes drift from generate-project.mjs", () => {
    const directory = mkdtempSync(join(tmpdir(), "wildbots-xcodeproj-sync-"));
    try {
      const iosRoot = join(directory, "ios");
      mkdirSync(join(iosRoot, "AgentInterface"), { recursive: true });
      writeFileSync(join(iosRoot, "version.json"), versionJson("1.0", "48"));
      writeFileSync(join(iosRoot, "AgentInterface/App.swift"), "struct App {}\n");
      writeProject(iosRoot);
      expect(checkProjectSync(iosRoot)).toEqual({ ok: true, staleFiles: [] });

      // Adding an unregistered Swift file makes project.pbxproj stale.
      const extraSwift = join(iosRoot, "AgentInterface/UnregisteredFeature.swift");
      writeFileSync(extraSwift, "struct UnregisteredFeature {}\n");
      expect(checkProjectSync(iosRoot)).toEqual({
        ok: false,
        staleFiles: ["ios/AgentInterface.xcodeproj/project.pbxproj"],
      });

      // Regenerating brings it back in sync, then mutating CURRENT_PROJECT_VERSION breaks it again.
      writeProject(iosRoot);
      expect(checkProjectSync(iosRoot)).toEqual({ ok: true, staleFiles: [] });
      const pbxprojPath = join(iosRoot, "AgentInterface.xcodeproj/project.pbxproj");
      const originalPbxproj = readFileSync(pbxprojPath, "utf8");
      const mutatedPbxproj = originalPbxproj.replace(
        /CURRENT_PROJECT_VERSION = "\d+";/,
        'CURRENT_PROJECT_VERSION = "999";',
      );
      expect(mutatedPbxproj).not.toBe(originalPbxproj);
      writeFileSync(pbxprojPath, mutatedPbxproj);
      expect(checkProjectSync(iosRoot)).toEqual({
        ok: false,
        staleFiles: ["ios/AgentInterface.xcodeproj/project.pbxproj"],
      });

      // Mutating a shared scheme flags that exact scheme file.
      writeProject(iosRoot);
      const watchSchemePath = join(
        iosRoot,
        "AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterfaceWatch.xcscheme",
      );
      writeFileSync(watchSchemePath, `${readFileSync(watchSchemePath, "utf8")}<!-- drift -->\n`);
      expect(checkProjectSync(iosRoot)).toEqual({
        ok: false,
        staleFiles: [
          "ios/AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterfaceWatch.xcscheme",
        ],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("exits 1 with stale file names and remediation command on generate-project.mjs --check", () => {
    const directory = mkdtempSync(join(tmpdir(), "wildbots-xcodeproj-cli-"));
    try {
      const iosRoot = join(directory, "ios");
      mkdirSync(join(iosRoot, "tools"), { recursive: true });
      mkdirSync(join(iosRoot, "AgentInterface"), { recursive: true });
      const generatorScript = join(iosRoot, "tools/generate-project.mjs");
      copyFileSync(join(root, "ios/tools/generate-project.mjs"), generatorScript);
      writeFileSync(join(iosRoot, "version.json"), versionJson("1.0", "48"));
      writeFileSync(join(iosRoot, "AgentInterface/App.swift"), "struct App {}\n");

      const generated = spawnSync(process.execPath, [generatorScript], {
        cwd: directory,
        encoding: "utf8",
      });
      expect(generated.status).toBe(0);

      const okCheck = spawnSync(process.execPath, [generatorScript, "--check"], {
        cwd: directory,
        encoding: "utf8",
      });
      expect(okCheck.status).toBe(0);

      const pbxprojPath = join(iosRoot, "AgentInterface.xcodeproj/project.pbxproj");
      writeFileSync(
        pbxprojPath,
        readFileSync(pbxprojPath, "utf8").replace(
          /CURRENT_PROJECT_VERSION = "\d+";/,
          'CURRENT_PROJECT_VERSION = "999";',
        ),
      );

      const staleCheck = spawnSync(process.execPath, [generatorScript, "--check"], {
        cwd: directory,
        encoding: "utf8",
      });
      expect(staleCheck.status).toBe(1);
      expect(staleCheck.stderr).toContain("ios/AgentInterface.xcodeproj/project.pbxproj");
      expect(staleCheck.stderr).toContain("Run: node ios/tools/generate-project.mjs");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("iOS archive gate: a full passing run for these iOS inputs", () => {
  const evidence = {
    source: "abc",
    key: "k",
    summary: "/s.txt",
    result: "/r.xcresult",
    tests: { passed: 700, failed: 0, skipped: 29, expectedFailures: 1 },
  };
  const exec = (
    reply: Partial<{ status: number | null; stdout: string; stderr: string; error: Error }>,
  ) => vi.fn((..._args: unknown[]) => ({ status: 0, stdout: "", stderr: "", ...reply }));

  it("returns the evidence for the receipt, with skips and an expected failure allowed", () => {
    const run = exec({ stdout: JSON.stringify(evidence) });
    expect(requireFullIosValidation(root, run)).toEqual(evidence);
    expect(run).toHaveBeenCalledWith(
      "node",
      [join(root, ".agents/tools/ios-validation-state.mjs"), "full-run"],
      root,
    );
  });

  it("relays the tool's reason and names the command that produces a run", () => {
    for (const reason of [
      "No passing iOS validation exists for the current iOS inputs (sha).",
      "Only a partial run (-only-testing or -skip-testing) passed for the current iOS inputs (sha).",
    ]) {
      const refusal = (() => {
        try {
          requireFullIosValidation(root, exec({ status: 1, stderr: reason + "\n" }));
          return undefined;
        } catch (error) {
          return (error as Error).message;
        }
      })();
      expect(refusal).toContain(reason);
      expect(refusal).toContain(validateCommand);
    }
  });

  it("refuses when the evidence cannot be read, and says that instead of claiming no run exists", () => {
    for (const reply of [
      { status: 2, stderr: "iOS validation evidence: boom" },
      { status: null },
      { status: 0, error: new Error("spawn node ENOENT") },
    ]) {
      expect(() => requireFullIosValidation(root, exec(reply))).toThrow(
        "Could not read the iOS validation evidence",
      );
    }
    expect(() =>
      requireFullIosValidation(root, exec({ status: 2, stderr: "iOS validation evidence: boom" })),
    ).toThrow(validateCommand);
  });

  it("refuses success output that is not usable evidence, or that records a failure", () => {
    for (const stdout of [
      "",
      "not json",
      "{}",
      JSON.stringify({ ...evidence, tests: undefined }),
    ]) {
      expect(() => requireFullIosValidation(root, exec({ stdout }))).toThrow(
        "evidence was unreadable",
      );
    }
    expect(() =>
      requireFullIosValidation(
        root,
        exec({ stdout: JSON.stringify({ ...evidence, tests: { ...evidence.tests, failed: 2 } }) }),
      ),
    ).toThrow("records 2 failing tests");
  });
});

describe("publish-ios archive refuses before it touches the host, credentials or Apple", () => {
  // A copy of the tool in a throwaway repository with no validation records, so no outcome here can
  // reach a signing or App Store Connect step. The copy resolves its repository from its own location.
  const archive = (
    version: string,
    build: string,
    held = "27",
    options: { generate?: boolean; mutatePbxproj?: boolean } = {},
  ) => {
    const { generate = true, mutatePbxproj = false } = options;
    const directory = mkdtempSync(join(tmpdir(), "wildbots-archive-gate-"));
    try {
      mkdirSync(join(directory, ".agents/tools"), { recursive: true });
      mkdirSync(join(directory, "scripts"), { recursive: true });
      mkdirSync(join(directory, "ios/tools"), { recursive: true });
      for (const name of [
        "publish-ios.mjs",
        "apple-api.mjs",
        "ios-release-gate.mjs",
        "ios-validation-state.mjs",
        "ios-build-fingerprint.mjs",
      ])
        copyFileSync(join(root, ".agents/tools", name), join(directory, ".agents/tools", name));
      copyFileSync(join(root, "scripts/ci-changes.ts"), join(directory, "scripts/ci-changes.ts"));
      const generatorScript = join(directory, "ios/tools/generate-project.mjs");
      copyFileSync(join(root, "ios/tools/generate-project.mjs"), generatorScript);
      writeFileSync(join(directory, "ios/version.json"), versionJson("1.0", held));
      writeFileSync(join(directory, "ios/Input.swift"), "source");
      if (generate) {
        const genResult = spawnSync(process.execPath, [generatorScript], {
          cwd: directory,
          encoding: "utf8",
          timeout: 20000,
        });
        expect(genResult.status).toBe(0);
      }
      if (mutatePbxproj) {
        const pbxprojPath = join(directory, "ios/AgentInterface.xcodeproj/project.pbxproj");
        writeFileSync(
          pbxprojPath,
          readFileSync(pbxprojPath, "utf8").replace(
            `CURRENT_PROJECT_VERSION = "${held}";`,
            'CURRENT_PROJECT_VERSION = "999";',
          ),
        );
      }
      spawnSync("git", ["init", "-q", directory]);
      const result = spawnSync(
        process.execPath,
        [join(directory, ".agents/tools/publish-ios.mjs"), "archive", version, build],
        { cwd: directory, encoding: "utf8", timeout: 20000 },
      );
      return { status: result.status, stderr: result.stderr };
    } finally {
      rmSync(directory, { recursive: true });
    }
  };

  it("refuses a build number the repository does not hold", () => {
    const result = archive("1.0", "28");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("BUILD 28 does not match CURRENT_PROJECT_VERSION 27");
  });

  it("refuses an out-of-sync Xcode project before checking validation or Apple", () => {
    const result = archive("1.0", "27", "27", { mutatePbxproj: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ios/AgentInterface.xcodeproj/project.pbxproj");
    expect(result.stderr).toContain("Run: node ios/tools/generate-project.mjs");
    expect(result.stderr).not.toContain("No passing iOS validation exists");
  });

  it("refuses when no full validation passed for the iOS inputs, naming the command to run one", () => {
    const result = archive("1.0", "27");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No passing iOS validation exists");
    expect(result.stderr).toContain(validateCommand);
    expect(result.stderr).not.toContain("Mac mini");
  });

  it("includes embedded Watch targets in release provisioning profile specifiers and bundle paths", () => {
    const byName = new Map(
      identifiers.map((item: { name: string; identifier: string; bundlePath: string }) => [
        item.name,
        item,
      ]),
    );
    expect(byName.get("AgentInterfaceWatch")).toEqual({
      name: "AgentInterfaceWatch",
      identifier: "dev.agentinterface.ios.watchkitapp",
      bundlePath: "Watch/AgentInterfaceWatch.app",
    });
    expect(byName.get("AgentInterfaceWatchWidgets")).toEqual({
      name: "AgentInterfaceWatchWidgets",
      identifier: "dev.agentinterface.ios.watchkitapp.widgets",
      bundlePath: "Watch/AgentInterfaceWatch.app/PlugIns/AgentInterfaceWatchWidgets.appex",
    });
    const pbxproj = readFileSync(
      join(root, "ios/AgentInterface.xcodeproj/project.pbxproj"),
      "utf8",
    );
    for (const { name } of identifiers as Array<{ name: string }>) {
      expect(pbxproj).toContain(`PROVISIONING_PROFILE_SPECIFIER = "$(WILDBOTS_PROFILE_${name})";`);
    }
  });
});
