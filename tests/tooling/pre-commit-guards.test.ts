import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listStagedPaths,
  runPreCommitGuards,
  stagedGuardsFor,
  // @ts-expect-error plain ESM script without .d.ts
} from "../../scripts/pre-commit-guards.mjs";

describe("pre-commit-guards", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("runs repo-wide guards for deleted, renamed, and modified docs and iOS project inputs once", () => {
    expect(
      stagedGuardsFor(["docs/Backups.md", "docs/Other.md"]).map((g: { label: string }) => g.label),
    ).toEqual(["check:docs"]);
    expect(
      stagedGuardsFor(["ios/AgentInterfaceTests/ComputerControlTests.swift"]).map(
        (g: { label: string }) => g.label,
      ),
    ).toEqual(["ios:project"]);
    expect(stagedGuardsFor(["src/app.ts"])).toEqual([]);
  });

  it("includes staged deletions and renames while ignoring unstaged edits", () => {
    const repo = mkdtempSync(join(tmpdir(), "wb-precommit-"));
    temps.push(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q", "-b", "main");
    mkdirSync(join(repo, "docs"), { recursive: true });
    mkdirSync(join(repo, "ios/AgentInterfaceTests"), { recursive: true });
    writeFileSync(join(repo, "docs/Backups.md"), "ok\n");
    writeFileSync(join(repo, "ios/AgentInterfaceTests/Old.swift"), "// swift\n");
    writeFileSync(join(repo, "ios/AgentInterfaceTests/Unstaged.swift"), "// swift\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");

    // Stage deletion of doc and rename of Swift file; leave unrelated edit unstaged.
    rmSync(join(repo, "docs/Backups.md"));
    git("add", "-u", "docs/Backups.md");
    git("mv", "ios/AgentInterfaceTests/Old.swift", "ios/AgentInterfaceTests/New.swift");
    writeFileSync(join(repo, "README.md"), "unstaged doc edit\n");

    const staged = listStagedPaths(repo);
    expect(staged).toEqual([
      "docs/Backups.md",
      "ios/AgentInterfaceTests/New.swift",
      "ios/AgentInterfaceTests/Old.swift",
    ]);
    expect(staged).not.toContain("README.md");

    const spawnImpl = vi.fn(() => ({ status: 0 }));
    expect(runPreCommitGuards({ cwd: repo, paths: staged, spawnImpl })).toBe(0);
    expect(spawnImpl).toHaveBeenCalledTimes(2);
    expect(spawnImpl).toHaveBeenNthCalledWith(1, "node", ["scripts/check-doc-budget.ts"], {
      cwd: repo,
      stdio: "inherit",
    });
    expect(spawnImpl).toHaveBeenNthCalledWith(
      2,
      "node",
      ["ios/tools/generate-project.mjs", "--check"],
      {
        cwd: repo,
        stdio: "inherit",
      },
    );
  });
});
