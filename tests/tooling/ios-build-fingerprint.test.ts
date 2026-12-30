import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildFingerprint,
  requireChangedBuild,
  shippedWithFingerprint,
  // @ts-expect-error Plain JavaScript operator module.
} from "../../.agents/tools/ios-build-fingerprint.mjs";

const made: string[] = [];
afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const temporary = (prefix: string) => {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  made.push(directory);
  return directory;
};
const project = (build: string, extra = "") =>
  `buildSettings = {MARKETING_VERSION = "1.0"; CURRENT_PROJECT_VERSION = "${build}";${extra}};\n`.repeat(
    2,
  );

/** A repository holding a minimal iOS tree, committed, with helpers to change it and commit again. */
function repository() {
  const repo = temporary("wildbots-fingerprint-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.test",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.test",
      },
    }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) write(path, content);
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const first = commit({
    "ios/version.json": JSON.stringify({ MARKETING_VERSION: "1.0", CURRENT_PROJECT_VERSION: "49" }),
    "ios/AgentInterface.xcodeproj/project.pbxproj": project("49"),
    "ios/AgentInterface/App.swift": "struct App {}\n",
    "ios/AgentInterfaceTests/AppTests.swift": "final class AppTests {}\n",
    "ios/README.md": "# iOS\n",
    "src/web.ts": "export {};\n",
  });
  return { repo, commit, first };
}

describe("iOS build fingerprint", () => {
  it("is the same for a commit that only bumps the build number, so a no-op upload is caught", () => {
    const { repo, commit, first } = repository();
    const bumped = commit({
      "ios/version.json": JSON.stringify({
        MARKETING_VERSION: "1.0",
        CURRENT_PROJECT_VERSION: "50",
      }),
      "ios/AgentInterface.xcodeproj/project.pbxproj": project("50"),
    });
    expect(buildFingerprint(repo, bumped)).toBe(buildFingerprint(repo, first));
  });

  it("ignores what never ships: tests, docs and files outside ios/", () => {
    const { repo, commit, first } = repository();
    const changed = commit({
      "ios/AgentInterfaceTests/AppTests.swift": "final class AppTests { func testMore() {} }\n",
      "ios/README.md": "# iOS, revised\n",
      "src/web.ts": "export const changed = true;\n",
    });
    expect(buildFingerprint(repo, changed)).toBe(buildFingerprint(repo, first));
  });

  it("changes with app source, project settings other than the build number, or the marketing version", () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["app source", { "ios/AgentInterface/App.swift": "struct App { var changed = true }\n" }],
      ["a new app file", { "ios/AgentInterface/New.swift": "struct New {}\n" }],
      [
        "a project setting",
        { "ios/AgentInterface.xcodeproj/project.pbxproj": project("49", " SWIFT_VERSION = 6.0;") },
      ],
      [
        "the marketing version",
        {
          "ios/version.json": JSON.stringify({
            MARKETING_VERSION: "1.1",
            CURRENT_PROJECT_VERSION: "49",
          }),
        },
      ],
    ];
    for (const [name, files] of cases) {
      const { repo, commit, first } = repository();
      expect(buildFingerprint(repo, commit(files)), name).not.toBe(buildFingerprint(repo, first));
    }
  });
});

describe("publish-ios refuses a build identical to one already sent to Apple", () => {
  const fingerprint = "a".repeat(64);
  function scratch(
    releases: Record<string, { release?: object; distributed?: boolean; raw?: string }>,
  ) {
    const root = temporary("wildbots-scratch-");
    for (const [name, { release, distributed, raw }] of Object.entries(releases)) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "release.json"), raw ?? JSON.stringify(release));
      if (distributed) writeFileSync(join(root, name, "distributed.json"), "{}");
    }
    return root;
  }
  const release = (build: number, extra: object = {}) => ({
    version: "1.0",
    build,
    commit: "0123456789abcdef0123",
    fingerprint,
    ...extra,
  });

  it("names the earlier build, its state and the override", () => {
    const root = scratch({
      "1.0-49": {
        release: release(49, { uploadAttemptedAt: "t", uploadedAt: "t" }),
        distributed: true,
      },
    });
    expect(() => requireChangedBuild(root, fingerprint, "1.0-50")).toThrow(
      /identical to 1\.0 \(49\) distributed from 0123456789ab.*--force/,
    );
  });

  it("counts an upload that was attempted, uploaded or distributed, and nothing short of that", () => {
    const root = scratch({
      "1.0-46": { release: release(46) },
      "1.0-47": { release: release(47, { uploadAttemptedAt: "t" }) },
      "1.0-48": { release: release(48, { uploadAttemptedAt: "t", uploadedAt: "t" }) },
      "1.0-49": {
        release: release(49, { uploadAttemptedAt: "t", uploadedAt: "t" }),
        distributed: true,
      },
    });
    expect(
      shippedWithFingerprint(root, fingerprint, "1.0-50").map(
        (m: { build: number; state: string }) => [m.build, m.state],
      ),
    ).toEqual([
      [47, "upload attempted"],
      [48, "uploaded"],
      [49, "distributed"],
    ]);
  });

  it("lets through a different app, its own receipt, older receipts without a fingerprint and unreadable ones", () => {
    const root = scratch({
      "1.0-45": { release: { version: "1.0", build: 45, uploadAttemptedAt: "t" } },
      "1.0-48": { release: release(48, { fingerprint: "b".repeat(64), uploadAttemptedAt: "t" }) },
      "1.0-49": { raw: "{ not json" },
      "1.0-50": { release: release(50, { uploadAttemptedAt: "t" }) },
    });
    expect(requireChangedBuild(root, fingerprint, "1.0-50")).toEqual([]);
    expect(requireChangedBuild(join(root, "missing"), fingerprint, "1.0-50")).toEqual([]);
  });

  it("warns and returns the matches for the receipt when forced", () => {
    const root = scratch({
      "1.0-49": { release: release(49, { uploadAttemptedAt: "t", uploadedAt: "t" }) },
    });
    const warn = vi.fn();
    const matches = requireChangedBuild(root, fingerprint, "1.0-50", { force: true, warn });
    expect(matches.map((m: { build: number }) => m.build)).toEqual([49]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/identical to 1\.0 \(49\) uploaded.*--force was passed/),
    );
  });
});
