/** The CI rules a workflow edit could break without any job turning red. */

import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateGateResults,
  gateClasses,
  runGateCheck,
  TEST_DIRECTORY,
} from "../../ios/tools/ci-gate-tests.ts";
import {
  AREA_CHECK_RUNS,
  changedAreas,
  classify,
  IOS_INPUTS_OUTSIDE_IOS,
} from "../../scripts/ci-changes.ts";
import { REQUIRED_CHECK } from "../../scripts/deploy.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const workflows = join(root, ".github", "workflows");
const workflow = (name: string) => readFileSync(join(workflows, name), "utf8");

describe("workflows", () => {
  it("has the required summary job, under the name deploys look for, wait for every other job", () => {
    const checks = workflow("checks.yml");
    const jobs = [...checks.slice(checks.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):$/gm)]
      .map((match) => match[1])
      .filter((job): job is string => job !== undefined);
    const summary = checks.slice(checks.indexOf("\n  required:\n"));
    expect(summary).toContain(`name: ${REQUIRED_CHECK}\n`);
    const needs = /^ {4}needs: \[(.*)\]$/m.exec(summary)![1]!.split(", ");
    expect(needs.sort()).toEqual(jobs.filter((job) => job !== "required").sort());
    // A path filter here would leave the required check pending forever.
    expect(checks).not.toMatch(/^\s+paths(-ignore)?:/m);
  });

  describe("the required summary", () => {
    const checks = workflow("checks.yml");
    const run = checks.slice(checks.indexOf("        run: |\n", checks.indexOf("\n  required:\n")));
    const body = run.replace("        run: |\n", "").replace(/^ {10}/gm, "");
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const passes = (cases: readonly [Record<string, string>, Record<string, string>][]) => {
      const script = cases
        .map(([changed, results]) => {
          const rendered = body.replace(
            /\$\{\{ needs\.([\w-]+)\.result \}\}/g,
            (_, job: string) => results[job] ?? "success",
          );
          expect(rendered).not.toContain("${{");
          const exports = Object.entries(changed)
            .map(([key, value]) => `export ${key}=${quote(value)}`)
            .join("; ");
          return `( ${exports}\n${rendered}\n) >/dev/null 2>&1; echo $?`;
        })
        .join("\n");
      return execFileSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH },
        encoding: "utf8",
      })
        .trim()
        .split("\n")
        .map((code) => code === "0");
    };
    const all = { APP: "true", IOS: "true", MAC: "true" };

    it("reads every job it waits for", () => {
      const needs = /^ {4}needs: \[(.*)\]$/m.exec(
        checks.slice(checks.indexOf("\n  required:\n")),
      )![1];
      for (const job of needs!.split(", "))
        expect(run).toContain(`check ${job} "\${{ needs.${job}.result }}"`);
      for (const area of ["app", "ios", "mac"])
        expect(checks).toContain(
          `          ${area.toUpperCase()}: \${{ needs.changes.outputs.${area} }}\n`,
        );
    });

    it("passes when all pass, or when a job the change does not need is skipped", () => {
      expect(
        passes([
          [all, {}],
          [
            { APP: "true", IOS: "false", MAC: "false" },
            { ios: "skipped", mac: "skipped" },
          ],
        ]),
      ).toEqual([true, true]);
    });

    it("fails when a needed job ends as failure, cancelled, skipped, or empty", () => {
      const jobs = ["changes", "application", "tests", "bun", "browser", "ios", "mac"] as const;
      const bad = ["failure", "cancelled", "skipped", ""] as const;
      const rows = bad.flatMap((result) => jobs.map((job) => [job, result] as const));
      const outcomes = passes(rows.map(([job, result]) => [all, { [job]: result }]));
      expect(rows.map(([job, result], index) => [job, result, outcomes[index]])).toEqual(
        rows.map(([job, result]) => [job, result, false]),
      );
    });

    it("fails when an unneeded job ran and failed, or the areas are unknown", () => {
      const skipped = { bun: "skipped", browser: "skipped", ios: "skipped", mac: "skipped" };
      const areas = ["APP", "IOS", "MAC"] as const;
      const outcomes = passes([
        [{ ...all, IOS: "false" }, { ios: "failure" }],
        [{ APP: "false", IOS: "false", MAC: "false" }, skipped],
        ...areas.map((area): [Record<string, string>, Record<string, string>] => [
          { APP: "false", IOS: "false", MAC: "false", [area]: "" },
          skipped,
        ]),
      ]);
      expect(outcomes).toEqual([false, true, false, false, false]);
    });
  });

  it("only runs on free standard runners", () => {
    const labels = readdirSync(workflows).flatMap((name) =>
      [...workflow(name).matchAll(/^\s+runs-on:\s*(.+)$/gm)].map((match) => match[1]!.trim()),
    );
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(["ubuntu-latest", "macos-26", "xcode-27"]).toContain(label);
  });

  it("shards Vitest and browser smoke tests with distinct artifact names", () => {
    const checks = workflow("checks.yml");
    expect(checks).toContain("node scripts/check-parallel.ts --skip test");
    expect(checks).toContain("--shard=${{ matrix.shard }}/3");
    expect(checks).toContain("restore-keys: vitest-v1-${{ matrix.shard }}-");
    expect(checks).toContain('baseline=(--baseline "$summary")');
    expect(checks).toContain("success() && steps.timings.outputs.complete == 'true'");
    expect(checks).toContain("uses: actions/cache/save@");
    expect(checks).toContain('--summary-json "$summary.next"');
    expect(checks).toContain("--shard=${{ matrix.shard }}/2");
    expect(checks).toContain("name: playwright-report-${{ matrix.project }}-${{ matrix.shard }}");
  });

  it("keeps workflow permissions minimal and matches AREA_CHECK_RUNS to real workflow job names", () => {
    const checks = workflow("checks.yml");
    const ios = workflow("ios.yml");
    const mac = workflow("mac.yml");

    // Top-level permissions stay contents: read; only `changes` adds pull-requests: read and checks: read.
    const topPermissions = checks.slice(0, checks.indexOf("\njobs:\n"));
    expect(topPermissions).toMatch(/^permissions:\n {2}contents: read$/m);
    const jobBlocks = [
      ...checks
        .slice(checks.indexOf("\njobs:\n"))
        .matchAll(/^ {2}([\w-]+):\n([\s\S]*?)(?=^ {2}[\w-]+:\n|(?![\s\S]))/gm),
    ];
    expect(jobBlocks.length).toBeGreaterThanOrEqual(7);
    for (const [, jobName, body] of jobBlocks) {
      if (jobName === "changes") {
        expect(body).toContain(
          "    permissions:\n      contents: read\n      pull-requests: read\n      checks: read\n",
        );
      } else {
        expect(body, `${jobName} must not widen permissions`).not.toContain("permissions:");
      }
    }

    const jobName = (text: string, id: string) =>
      new RegExp(`^ {2}${id}:\\n(?: {4}[^\\n]*\\n)*? {4}name:\\s*(.+)$`, "m")
        .exec(text)?.[1]
        ?.trim();
    const bunName = jobName(checks, "bun");
    const browserName = jobName(checks, "browser");
    const iosCallName = jobName(checks, "ios");
    const iosJobName = jobName(ios, "unit");
    const macCallName = jobName(checks, "mac");
    const macJobName = jobName(mac, "swift-test");

    expect(AREA_CHECK_RUNS.app).toEqual([
      bunName,
      browserName?.replace("${{ matrix.project }}", "chromium").replace("${{ matrix.shard }}", "1"),
      browserName?.replace("${{ matrix.project }}", "chromium").replace("${{ matrix.shard }}", "2"),
      browserName?.replace("${{ matrix.project }}", "webkit").replace("${{ matrix.shard }}", "1"),
      browserName?.replace("${{ matrix.project }}", "webkit").replace("${{ matrix.shard }}", "2"),
    ]);
    expect(AREA_CHECK_RUNS.ios).toEqual([`${iosCallName} / ${iosJobName}`]);
    expect(AREA_CHECK_RUNS.mac).toEqual([`${macCallName} / ${macJobName}`]);
  });
});

describe("which areas a change touches", () => {
  const none = { app: false, ios: false, mac: false };
  it.each([
    [["docs/Hosting.md", "README.md"], none],
    [["ios/tools/README.md"], none],
    [["ios/README.md", "mac/README.md", "mac/Sandbox/README.md"], none],
    [["ios/tools/README.md", "ios/AgentInterface/App.swift"], { ...none, ios: true }],
    [["ios/AgentInterface/App.swift", "docs/Hosting.md"], { ...none, ios: true }],
    [["ios/AgentInterfaceTests/Contract/sample.md"], { ...none, ios: true }],
    [["ios/AgentInterfaceTests/Fixtures/note.md"], { ...none, ios: true }],
    [["mac/Tests/WildBotsMacCoreTests/Fixtures/case.md"], { ...none, mac: true }],
    [["mac/Package.swift"], { ...none, mac: true }],
    [["mac/version.json"], { ...none, app: true, mac: true }],
    [["src/app/App.tsx"], { ...none, app: true }],
    [["ios/tools/README.md", "package.json"], { app: true, ios: false, mac: false }],
    [["src/shared/computer-help.json"], { app: true, ios: true, mac: false }],
    [[".github/workflows/ios.yml"], { app: true, ios: true, mac: false }],
    [[".github/workflows/mac.yml"], { app: true, ios: false, mac: true }],
    [[".github/workflows/checks.yml"], { app: true, ios: true, mac: true }],
    [[".swiftlint.yml"], { app: false, ios: true, mac: true }],
    [[".swiftlint.baseline.json"], { app: false, ios: true, mac: true }],
  ])("classifies %j", (files, areas) => {
    expect(classify(files)).toEqual(areas);
  });

  it("knows every file outside ios/ that a Swift test reads", () => {
    const read = readdirSync(TEST_DIRECTORY)
      .filter((name) => name.endsWith(".swift"))
      .flatMap((name) => [
        ...readFileSync(join(TEST_DIRECTORY, name), "utf8").matchAll(
          /appendingPathComponent\("\.\.\/\.\.\/([^"]+)"/g,
        ),
      ])
      .map((match) => match[1]);
    expect(read).not.toEqual([]);
    expect(IOS_INPUTS_OUTSIDE_IOS).toEqual(expect.arrayContaining(read));
  });

  let repo: string | undefined;
  afterEach(() => repo && rmSync(repo, { recursive: true, force: true }));

  it("reads a pull request against its base, always checks the server on main without PR proof, and runs all when unsure", async () => {
    repo = mkdtempSync(join(tmpdir(), "wildbots-ci-changes-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "notes.md"), "hello\n");
    git("add", ".");
    git("commit", "-q", "-m", "docs");

    expect(await changedAreas({ event: "pull_request", base: "", cwd: repo, token: "" })).toEqual(
      none,
    );
    expect(await changedAreas({ event: "push", base, cwd: repo, token: "" })).toEqual({
      ...none,
      app: true,
    });
    const all = { app: true, ios: true, mac: true };
    for (const unsure of ["", "0".repeat(40), "f".repeat(40)])
      expect(await changedAreas({ event: "push", base: unsure, cwd: repo, token: "" })).toEqual(
        all,
      );
    expect(await changedAreas({ event: "workflow_dispatch", base, cwd: repo, token: "" })).toEqual(
      all,
    );
  });

  it("skips verified areas on squash-merge pushes only when tree matches, checks succeeded, and CI files did not change", async () => {
    repo = mkdtempSync(join(tmpdir(), "wildbots-ci-reuse-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");

    const commitFile = (relPath: string, content: string) => {
      const full = join(repo!, relPath);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
      git("add", ".");
      git("commit", "-q", "-m", `touch ${relPath}`);
      return { sha: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
    };

    const makeFetch = (options: {
      headSha: string;
      prHeadSha?: string;
      prTreeSha: string;
      checkRuns: Array<{
        id: number;
        name: string;
        status: string;
        conclusion: string | null;
        appSlug?: string;
      }>;
      errorUrl?: string;
    }) => {
      const prHeadSha = options.prHeadSha ?? "1111111111111111111111111111111111111111";
      return (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (options.errorUrl && url.includes(options.errorUrl)) {
          return new Response("boom", { status: 500 });
        }
        if (url.endsWith(`/commits/${options.headSha}/pulls`)) {
          return Response.json([
            {
              number: 560,
              merge_commit_sha: options.headSha,
              head: { sha: prHeadSha },
            },
          ]);
        }
        if (url.endsWith(`/commits/${prHeadSha}`)) {
          return Response.json({ sha: prHeadSha, commit: { tree: { sha: options.prTreeSha } } });
        }
        if (url.includes(`/commits/${prHeadSha}/check-runs`)) {
          return Response.json({
            total_count: options.checkRuns.length,
            check_runs: options.checkRuns.map((run) => ({
              id: run.id,
              name: run.name,
              status: run.status,
              conclusion: run.conclusion,
              app: { slug: run.appSlug ?? "github-actions" },
            })),
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch;
    };

    const allSuccessRuns = [
      ...AREA_CHECK_RUNS.app,
      ...AREA_CHECK_RUNS.ios,
      ...AREA_CHECK_RUNS.mac,
    ].map((name, idx) => ({
      id: idx + 1,
      name,
      status: "completed",
      conclusion: "success",
    }));

    // 1. Same tree and every area's GitHub Actions checks succeeded -> skips app and ios.
    const appAndIos = commitFile("src/app/App.tsx", "export const x = 1;\n");
    const appAndIos2 = commitFile("ios/AgentInterface/App.swift", "// swift\n");
    expect(
      await changedAreas({
        event: "push",
        base,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: appAndIos2.sha,
          prTreeSha: appAndIos2.tree,
          checkRuns: allSuccessRuns,
        }),
      }),
    ).toEqual({ app: false, ios: false, mac: false });

    // 2. Different tree SHA -> runs everything the push touched.
    expect(
      await changedAreas({
        event: "push",
        base,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: appAndIos2.sha,
          prTreeSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          checkRuns: allSuccessRuns,
        }),
      }),
    ).toEqual({ app: true, ios: true, mac: false });

    // 3. Skipped check run does not count as success (e.g. docs-only PR merged to main).
    const docsPush = commitFile("docs/Guide.md", "# guide\n");
    expect(
      await changedAreas({
        event: "push",
        base: appAndIos2.sha,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: docsPush.sha,
          prTreeSha: docsPush.tree,
          checkRuns: AREA_CHECK_RUNS.app.map((name, idx) => ({
            id: idx + 1,
            name,
            status: "completed",
            conclusion: "skipped",
          })),
        }),
      }),
    ).toEqual({ app: true, ios: false, mac: false });

    // 4. Failed latest check run on one browser shard keeps app=true while ios=false.
    expect(
      await changedAreas({
        event: "push",
        base: appAndIos.sha,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: docsPush.sha,
          prTreeSha: docsPush.tree,
          checkRuns: [
            ...allSuccessRuns,
            {
              id: 999,
              name: AREA_CHECK_RUNS.app[2]!,
              status: "completed",
              conclusion: "failure",
            },
          ],
        }),
      }),
    ).toEqual({ app: true, ios: false, mac: false });

    // 5. Third-party app check run with matching name cannot satisfy GitHub Actions checks.
    expect(
      await changedAreas({
        event: "push",
        base: appAndIos.sha,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: docsPush.sha,
          prTreeSha: docsPush.tree,
          checkRuns: allSuccessRuns.map((run) => ({ ...run, appSlug: "other-app" })),
        }),
      }),
    ).toEqual({ app: true, ios: true, mac: false });

    // 6. API error fails closed and runs all touched areas.
    expect(
      await changedAreas({
        event: "push",
        base: appAndIos.sha,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: docsPush.sha,
          prTreeSha: docsPush.tree,
          checkRuns: allSuccessRuns,
          errorUrl: "/check-runs",
        }),
      }),
    ).toEqual({ app: true, ios: true, mac: false });

    // 7. Editing a CI file (.github/actions/** or ios.yml) never skips even with green checks.
    const actionEdit = commitFile(".github/actions/setup-node-pnpm/action.yml", "name: x\n");
    expect(
      await changedAreas({
        event: "push",
        base: docsPush.sha,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: actionEdit.sha,
          prTreeSha: actionEdit.tree,
          checkRuns: allSuccessRuns,
        }),
      }),
    ).toEqual({ app: true, ios: false, mac: false });

    const iosWorkflowEdit = commitFile(".github/workflows/ios.yml", "name: iOS\n");
    expect(
      await changedAreas({
        event: "push",
        base: actionEdit.sha,
        cwd: repo,
        repository: "owner/repo",
        token: "tok",
        fetchImpl: makeFetch({
          headSha: iosWorkflowEdit.sha,
          prTreeSha: iosWorkflowEdit.tree,
          checkRuns: allSuccessRuns,
        }),
      }),
    ).toEqual({ app: true, ios: true, mac: false });
  });
});

describe("the iOS classes that block a pull request", () => {
  it("include every class in a contract or parity test file", () => {
    const declared = readdirSync(TEST_DIRECTORY)
      .filter((name) => /(Contract\w*|Parity)Tests\.swift$/.test(name))
      .map((name) => name.replace(".swift", ""));
    expect(declared).toContain("ContractFixtureTests");
    expect(gateClasses()).toEqual(expect.arrayContaining(declared));
  });

  it("refuses an empty selection, which xcodebuild would read as something else", () => {
    const empty = mkdtempSync(join(tmpdir(), "wildbots-gate-"));
    try {
      writeFileSync(join(empty, "Other.swift"), "final class OtherTests: XCTestCase {}\n");
      expect(() => gateClasses(empty)).toThrow("No contract or parity test class");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  function xcresultPayload(
    suites: Array<{
      name: string;
      result?: string;
      cases: Array<{ name: string; result: string }>;
    }>,
    bundleName = "AgentInterfaceTests",
    bundleType = "Unit test bundle",
  ) {
    return {
      testNodes: [
        {
          name: "AgentInterface",
          nodeType: "Test Plan",
          children: [
            {
              name: bundleName,
              nodeType: bundleType,
              children: suites.map((suite) => ({
                name: suite.name,
                nodeType: "Test Suite",
                ...(suite.result ? { result: suite.result } : {}),
                children: suite.cases.map((testCase) => ({
                  name: testCase.name,
                  nodeType: "Test Case",
                  result: testCase.result,
                })),
              })),
            },
          ],
        },
      ],
    };
  }

  it("evaluates xcresult payloads fail-closed for required classes and any other failed test", () => {
    const required = ["ContractFixtureTests", "HomeParityTests"];

    const allPass = evaluateGateResults(
      xcresultPayload([
        {
          name: "ContractFixtureTests",
          result: "Passed",
          cases: [{ name: "testDecodes()", result: "Passed" }],
        },
        {
          name: "HomeParityTests",
          result: "Passed",
          cases: [{ name: "testMatchesWeb()", result: "Passed" }],
        },
        {
          name: "OtherTests",
          result: "Passed",
          cases: [{ name: "testOther()", result: "Passed" }],
        },
      ]),
      required,
    );
    expect(allPass).toMatchObject({
      ok: true,
      gateFailures: [],
      otherFailures: [],
    });

    const gateFailure = evaluateGateResults(
      xcresultPayload([
        {
          name: "ContractFixtureTests",
          result: "Failed",
          cases: [{ name: "testDecodes()", result: "Failed" }],
        },
        {
          name: "HomeParityTests",
          result: "Passed",
          cases: [{ name: "testMatchesWeb()", result: "Passed" }],
        },
      ]),
      required,
    );
    expect(gateFailure.ok).toBe(false);
    expect(gateFailure.gateFailures).toEqual(["ContractFixtureTests/testDecodes() (Failed)"]);

    const otherFailure = evaluateGateResults(
      xcresultPayload([
        {
          name: "ContractFixtureTests",
          result: "Passed",
          cases: [{ name: "testDecodes()", result: "Passed" }],
        },
        {
          name: "HomeParityTests",
          result: "Passed",
          cases: [{ name: "testMatchesWeb()", result: "Passed" }],
        },
        {
          name: "OtherTests",
          result: "Failed",
          cases: [{ name: "testFlaky()", result: "Failed" }],
        },
      ]),
      required,
    );
    expect(otherFailure.ok).toBe(false);
    expect(otherFailure.otherFailures).toEqual(["OtherTests/testFlaky() (Failed)"]);

    const missingGate = evaluateGateResults(
      xcresultPayload([
        {
          name: "ContractFixtureTests",
          result: "Passed",
          cases: [{ name: "testDecodes()", result: "Passed" }],
        },
      ]),
      required,
    );
    expect(missingGate.ok).toBe(false);
    expect(missingGate.missingGateClasses).toEqual(["HomeParityTests"]);

    const skippedOutGate = evaluateGateResults(
      xcresultPayload([
        {
          name: "ContractFixtureTests",
          result: "Passed",
          cases: [{ name: "testDecodes()", result: "Skipped" }],
        },
        {
          name: "HomeParityTests",
          result: "Passed",
          cases: [{ name: "testMatchesWeb()", result: "Passed" }],
        },
      ]),
      required,
    );
    expect(skippedOutGate.ok).toBe(false);
    expect(skippedOutGate.gateFailures).toEqual(["ContractFixtureTests (no passing test cases)"]);

    const suiteCrash = evaluateGateResults(
      xcresultPayload([
        {
          name: "ContractFixtureTests",
          result: "Failed",
          cases: [],
        },
        {
          name: "HomeParityTests",
          result: "Passed",
          cases: [{ name: "testMatchesWeb()", result: "Passed" }],
        },
      ]),
      required,
    );
    expect(suiteCrash.ok).toBe(false);
    expect(suiteCrash.gateFailures).toEqual(["ContractFixtureTests (suite Failed)"]);

    const wrongBundle = evaluateGateResults(
      xcresultPayload(
        [
          {
            name: "ContractFixtureTests",
            result: "Passed",
            cases: [{ name: "testDecodes()", result: "Passed" }],
          },
          {
            name: "HomeParityTests",
            result: "Passed",
            cases: [{ name: "testMatchesWeb()", result: "Passed" }],
          },
        ],
        "AgentInterfaceUITests",
        "UI test bundle",
      ),
      required,
    );
    expect(wrongBundle.ok).toBe(false);
    expect(wrongBundle.missingGateClasses).toEqual(required);

    for (const empty of [null, {}, { testNodes: [] }]) {
      expect(evaluateGateResults(empty, required).ok).toBe(false);
    }
  });

  it("runs the CLI gate check fail-closed on missing bundles, unreadable output, and any failed test", () => {
    const tmp = mkdtempSync(join(tmpdir(), "wildbots-gate-cli-"));
    try {
      const swiftDir = join(tmp, "tests");
      const binDir = join(tmp, "bin");
      const bundle = join(tmp, "unit.xcresult");
      mkdirSync(swiftDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        join(swiftDir, "ContractFixtureTests.swift"),
        "final class ContractFixtureTests: XCTestCase {}\n",
      );

      const stderr: string[] = [];
      const missingCode = runGateCheck(join(tmp, "missing.xcresult"), {
        directory: swiftDir,
        writeStderr: (line) => stderr.push(line),
      });
      expect(missingCode).toBe(1);
      expect(stderr.join("")).toContain("Result bundle not found");

      vi.stubEnv("IOS_TEST_REPORT", swiftDir); // Directory instead of file
      const otherCode = runGateCheck(bundle, {
        directory: swiftDir,
        execFileSyncImpl: () =>
          JSON.stringify(
            xcresultPayload([
              {
                name: "ContractFixtureTests",
                result: "Passed",
                cases: [{ name: "testOk()", result: "Passed" }],
              },
              {
                name: "OtherTests",
                result: "Failed",
                cases: [{ name: "testBoom()", result: "Failed" }],
              },
            ]),
          ),
        writeStderr: (line) => stderr.push(line),
      });
      expect(stderr.join("")).toContain("Unable to write iOS test timings");
      expect(otherCode).toBe(1);
      expect(stderr.join("")).toContain("OtherTests/testBoom()");

      const xcrunPath = join(binDir, "xcrun");
      writeFileSync(xcrunPath, `#!/usr/bin/env bash\necho '{"testNodes":[]}'\n`, "utf8");
      chmodSync(xcrunPath, 0o755);
      const cli = spawnSync(
        process.execPath,
        [join(root, "ios/tools/ci-gate-tests.ts"), "check", bundle],
        {
          env: { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
          encoding: "utf8",
        },
      );
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain("iOS gate check failed");
    } finally {
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs ios.yml unit tests once with timeouts, arm64-only build, and no way for a failed test to pass", () => {
    const ios = workflow("ios.yml");
    expect([...ios.matchAll(/xcodebuild test-without-building/g)]).toHaveLength(1);
    expect(ios).toContain("ARCHS=arm64");
    expect(ios).toContain("-collect-test-diagnostics on-failure");
    expect(ios).toContain("IOS_TEST_REPORT: build/ios-tests.json");
    expect(ios).toContain("path: build/ios-tests.json");
    expect(ios).toContain("-default-test-execution-time-allowance 60");
    expect(ios).toContain("-maximum-test-execution-time-allowance 60");
    expect(ios).toContain("node ios/tools/ci-gate-tests.ts check build/unit.xcresult");
    expect(ios).not.toContain("continue-on-error");
  });

  it("aligns ui-tests.yml with ios.yml Xcode and simulator settings and drops stale skips", () => {
    const ios = workflow("ios.yml");
    const ui = workflow("ui-tests.yml");
    const extract = (text: string, key: string) =>
      new RegExp(`^\\s+${key}:\\s*(.+)$`, "m").exec(text)?.[1]?.trim();
    expect(extract(ui, "runs-on")).toBe(extract(ios, "runs-on"));
    expect(extract(ui, "DEVELOPER_DIR")).toBe(extract(ios, "DEVELOPER_DIR"));
    expect(extract(ui, "DESTINATION")).toBe(extract(ios, "DESTINATION"));
    expect(ui).not.toContain("ScreenshotTourTests");
    expect(ui).toContain('-destination "$DESTINATION"');
  });

  it("validates manual ui-tests.yml only selectors and rejects empty or malformed segments", () => {
    const ui = workflow("ui-tests.yml");
    const match =
      /- name: Run native UI tests[\s\S]*?run: \|\n([\s\S]*?)\n      - name: Keep the result bundle/.exec(
        ui,
      );
    expect(match).toBeTruthy();
    const script = match![1]!.replace(/^          /gm, "");
    const run = (only: string) => {
      const bin = mkdtempSync(join(tmpdir(), "wb-ui-wf-"));
      try {
        const log = join(bin, "args.log");
        writeFileSync(
          join(bin, "xcodebuild"),
          `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(log)}\n`,
          { mode: 0o755 },
        );
        const res = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
          env: {
            ...process.env,
            ONLY: only,
            DESTINATION: "sim",
            PATH: `${bin}:${process.env.PATH}`,
          },
          encoding: "utf8",
        });
        const args = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
        return { status: res.status, stderr: res.stderr, args };
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    };

    expect(run("").args).toContain("-only-testing:AgentInterfaceUITests");
    const single = run("VaultFlowTests");
    expect(single.status).toBe(0);
    expect(single.args).toContain("-only-testing:AgentInterfaceUITests/VaultFlowTests");

    const multi = run("VaultFlowTests,DailyFlowTests/testSearchOpensTheMatchingReply");
    expect(multi.status).toBe(0);
    expect(multi.args).toContain("-only-testing:AgentInterfaceUITests/VaultFlowTests");
    expect(multi.args).toContain(
      "-only-testing:AgentInterfaceUITests/DailyFlowTests/testSearchOpensTheMatchingReply",
    );

    for (const bad of [",,", "VaultFlowTests,", ",VaultFlowTests", "A/B/C", "A/", "/B"]) {
      const res = run(bad);
      expect(res.status, `expected ${JSON.stringify(bad)} to fail`).toBe(1);
      expect(res.args).toEqual([]);
    }
  });
});
