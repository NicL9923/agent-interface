/** The CI rules a workflow edit could break without any job turning red. */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { gateClasses, TEST_DIRECTORY } from "../ios/tools/ci-gate-tests.mjs";
import { changedAreas, classify, IOS_INPUTS_OUTSIDE_IOS } from "../scripts/ci-changes.mjs";
import { REQUIRED_CHECK } from "../scripts/deploy.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const workflows = join(root, ".github", "workflows");
const workflow = (name: string) => readFileSync(join(workflows, name), "utf8");

describe("workflows", () => {
  it("has the required summary job, under the name deploys look for, wait for every other job", () => {
    const checks = workflow("checks.yml");
    const jobs = [...checks.slice(checks.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):$/gm)].map(
      (match) => match[1],
    );
    const summary = checks.slice(checks.indexOf("\n  required:\n"));
    expect(summary).toContain(`name: ${REQUIRED_CHECK}\n`);
    const needs = /^ {4}needs: \[(.*)\]$/m.exec(summary)![1].split(", ");
    expect(needs.sort()).toEqual(jobs.filter((job) => job !== "required").sort());
    // A path filter here would leave the required check pending forever.
    expect(checks).not.toMatch(/^\s+paths(-ignore)?:/m);
  });

  describe("the required summary", () => {
    const checks = workflow("checks.yml");
    const run = checks.slice(checks.indexOf("        run: |\n", checks.indexOf("\n  required:\n")));
    const passes = (changed: Record<string, string>, results: Record<string, string>) => {
      const script = run
        .replace("        run: |\n", "")
        .replace(/^ {10}/gm, "")
        .replace(
          /\$\{\{ needs\.([\w-]+)\.result \}\}/g,
          (_, job: string) => results[job] ?? "success",
        );
      expect(script).not.toContain("${{");
      try {
        execFileSync("bash", ["-c", script], {
          env: { PATH: process.env.PATH, ...changed },
          stdio: "pipe",
        });
        return true;
      } catch {
        return false;
      }
    };
    const all = { APP: "true", IOS: "true", MAC: "true" };

    it("reads every job it waits for", () => {
      const needs = /^ {4}needs: \[(.*)\]$/m.exec(
        checks.slice(checks.indexOf("\n  required:\n")),
      )![1];
      for (const job of needs.split(", "))
        expect(run).toContain(`check ${job} "\${{ needs.${job}.result }}"`);
      for (const area of ["app", "ios", "mac"])
        expect(checks).toContain(
          `          ${area.toUpperCase()}: \${{ needs.changes.outputs.${area} }}\n`,
        );
    });

    it("passes when all pass, or when a job the change does not need is skipped", () => {
      expect(passes(all, {})).toBe(true);
      expect(
        passes({ APP: "true", IOS: "false", MAC: "false" }, { ios: "skipped", mac: "skipped" }),
      ).toBe(true);
    });

    it.each(["failure", "cancelled", "skipped", ""])(
      "fails when a needed job ends as %j",
      (result) => {
        for (const job of ["changes", "application", "bun", "browser", "ios", "mac"])
          expect(passes(all, { [job]: result }), job).toBe(false);
      },
    );

    it("fails when an unneeded job ran and failed, or the areas are unknown", () => {
      expect(passes({ ...all, IOS: "false" }, { ios: "failure" })).toBe(false);
      const skipped = { bun: "skipped", browser: "skipped", ios: "skipped", mac: "skipped" };
      expect(passes({ APP: "false", IOS: "false", MAC: "false" }, skipped)).toBe(true);
      for (const area of ["APP", "IOS", "MAC"])
        expect(
          passes({ APP: "false", IOS: "false", MAC: "false", [area]: "" }, skipped),
          area,
        ).toBe(false);
    });
  });

  it("only runs on free standard runners", () => {
    const labels = readdirSync(workflows).flatMap((name) =>
      [...workflow(name).matchAll(/^\s+runs-on:\s*(.+)$/gm)].map((match) => match[1].trim()),
    );
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(["ubuntu-latest", "macos-26", "xcode-27"]).toContain(label);
  });
});

describe("which areas a change touches", () => {
  const none = { app: false, ios: false, mac: false };
  it.each([
    [["docs/Hosting.md", "README.md"], none],
    [["ios/AgentInterface/App.swift", "docs/Hosting.md"], { ...none, ios: true }],
    [["mac/Package.swift"], { ...none, mac: true }],
    [["mac/version.json"], { ...none, app: true, mac: true }],
    [["src/app/App.tsx"], { ...none, app: true }],
    [["ios/tools/README.md", "package.json"], { app: true, ios: true, mac: false }],
    [["src/shared/computer-help.json"], { app: true, ios: true, mac: false }],
    [[".github/workflows/ios.yml"], { app: true, ios: true, mac: false }],
    [[".github/workflows/mac.yml"], { app: true, ios: false, mac: true }],
    [[".github/workflows/checks.yml"], { app: true, ios: true, mac: true }],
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

  it("reads a pull request against its base, always checks the server on main, and runs all when unsure", () => {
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

    expect(changedAreas({ event: "pull_request", base: "", cwd: repo })).toEqual(none);
    expect(changedAreas({ event: "push", base, cwd: repo })).toEqual({ ...none, app: true });
    const all = { app: true, ios: true, mac: true };
    for (const unsure of ["", "0".repeat(40), "f".repeat(40)])
      expect(changedAreas({ event: "push", base: unsure, cwd: repo })).toEqual(all);
    expect(changedAreas({ event: "workflow_dispatch", base, cwd: repo })).toEqual(all);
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
});
