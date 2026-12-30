#!/usr/bin/env node
/**
 * Which areas a CI run touches, so `.github/workflows/checks.yml` can skip jobs without skipping
 * its required summary check. The Node and unit-test jobs are not gated here: they always run.
 *
 *   EVENT_NAME=pull_request|push|... [BASE=<commit>] node scripts/ci-changes.ts
 *
 * Writes `app`, `ios` and `mac` to GITHUB_OUTPUT. When it cannot tell what changed, it says all.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Areas {
  app: boolean;
  ios: boolean;
  mac: boolean;
}

interface CheckRunRecord {
  id: number;
  name: string;
  status?: string | undefined;
  conclusion?: string | null | undefined;
  app?: { slug?: string | undefined } | undefined;
}

const EVERYTHING: Areas = Object.freeze({ app: true, ios: true, mac: true });

/** Files outside `ios/` that a Swift test reads, so changing one can break the iOS job. */
export const IOS_INPUTS_OUTSIDE_IOS: readonly string[] = Object.freeze([
  "src/shared/computer-help.json",
]);

/** The server bundle reads this one Mac file, so a version bump alone still needs the app jobs. */
const APP_INPUTS_IN_MAC = "mac/version.json";

/** The CI definition itself: a change to it is tried on every job. */
const CI_FILES = new Set([".github/workflows/checks.yml", "scripts/ci-changes.ts"]);

/** Markdown inside test fixture folders still triggers native tests rather than docs-only. */
export const TEST_FIXTURE_SEGMENT =
  /(?:^|\/)(?:fixtures?|__fixtures__|test[-_]?fixtures?|testdata|contract|vectors)\//i;

export function isIosDocFile(file: string): boolean {
  return /^ios\/.*\.md$/.test(file) && !TEST_FIXTURE_SEGMENT.test(file);
}

/** Shared native-input manifest for CI selection and local iOS validation fingerprints. */
export function isIosInput(file: string): boolean {
  return (file.startsWith("ios/") && !isIosDocFile(file)) || IOS_INPUTS_OUTSIDE_IOS.includes(file);
}

/** GitHub Actions check-run names whose latest run must end in `success` to reuse a PR's result on push. */
export const AREA_CHECK_RUNS: Readonly<Record<keyof Areas, readonly string[]>> = Object.freeze({
  app: Object.freeze([
    "Bun (.bun-version)",
    "Browser smoke (chromium 1/2)",
    "Browser smoke (chromium 2/2)",
    "Browser smoke (webkit 1/2)",
    "Browser smoke (webkit 2/2)",
  ]),
  ios: Object.freeze(["iOS / Build and unit tests"]),
  mac: Object.freeze(["Mac companion / swift test (mac/)"]),
});

const MAX_CHECK_RUN_PAGES = 10;

function isDocFile(file: string): boolean {
  if (file.startsWith("docs/") || /^[^/]+\.md$/.test(file)) return true;
  if (file.startsWith("ios/") && isIosDocFile(file)) return true;
  return /^mac\/.*\.md$/.test(file) && !TEST_FIXTURE_SEGMENT.test(file);
}

/** Shared SwiftLint correctness gate config checked by both iOS and Mac jobs. */
const SWIFTLINT_FILES = new Set([".swiftlint.yml", ".swiftlint.baseline.json"]);

function isPushReuseBlocked(file: string): boolean {
  return (
    CI_FILES.has(file) ||
    SWIFTLINT_FILES.has(file) ||
    file === ".github/workflows/ios.yml" ||
    file === ".github/workflows/mac.yml" ||
    file.startsWith(".github/actions/")
  );
}

export function classify(files: string[]): Areas {
  if (files.some((file) => CI_FILES.has(file))) return EVERYTHING;
  return {
    // The web client, server and tooling: what the Bun and browser jobs check.
    app: files.some(
      (file) =>
        file === APP_INPUTS_IN_MAC ||
        (!isDocFile(file) && !SWIFTLINT_FILES.has(file) && !/^(ios|mac)\//.test(file)),
    ),
    ios: files.some(
      (file) =>
        isIosInput(file) || SWIFTLINT_FILES.has(file) || file === ".github/workflows/ios.yml",
    ),
    mac: files.some(
      (file) =>
        (file.startsWith("mac/") && !isDocFile(file)) ||
        SWIFTLINT_FILES.has(file) ||
        file === ".github/workflows/mac.yml",
    ),
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

async function fetchJson(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  token: string,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-interface-ci-changes",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${url}`);
  return await response.json();
}

async function fetchAllCheckRuns(
  fetchImpl: typeof globalThis.fetch,
  apiBase: string,
  repository: string,
  sha: string,
  token: string,
): Promise<CheckRunRecord[] | null> {
  const runs: CheckRunRecord[] = [];
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page++) {
    const raw = await fetchJson(
      fetchImpl,
      `${apiBase}/repos/${repository}/commits/${sha}/check-runs?per_page=100&page=${page}`,
      token,
    );
    const data = raw as { check_runs?: unknown; total_count?: unknown } | null;
    if (!data || !Array.isArray(data.check_runs)) return null;
    runs.push(...(data.check_runs as CheckRunRecord[]));
    const total = typeof data.total_count === "number" ? data.total_count : runs.length;
    if (runs.length >= total || data.check_runs.length < 100) return runs;
  }
  // Fail closed when pagination would truncate check runs.
  return null;
}

async function pruneVerifiedPushAreas(
  areas: Areas,
  {
    cwd,
    repository,
    token,
    apiUrl,
    fetchImpl,
  }: {
    cwd: string;
    repository?: string | undefined;
    token?: string | undefined;
    apiUrl: string;
    fetchImpl: typeof globalThis.fetch;
  },
): Promise<Areas> {
  if (
    !repository ||
    !/^[^/]+\/[^/]+$/.test(repository) ||
    !token ||
    typeof fetchImpl !== "function"
  ) {
    return areas;
  }
  const apiBase = apiUrl.replace(/\/+$/, "");
  try {
    const headSha = git(cwd, "rev-parse", "HEAD").trim();
    const headTree = git(cwd, "rev-parse", "HEAD^{tree}").trim();
    if (!headSha || !headTree) return areas;

    const pulls = await fetchJson(
      fetchImpl,
      `${apiBase}/repos/${repository}/commits/${headSha}/pulls`,
      token,
    );
    if (!Array.isArray(pulls)) return areas;
    const merged = pulls.filter(
      (pr): pr is { merge_commit_sha: string; head: { sha: string } } =>
        Boolean(pr) &&
        typeof pr === "object" &&
        (pr as { merge_commit_sha?: unknown }).merge_commit_sha === headSha &&
        typeof (pr as { head?: { sha?: unknown } }).head?.sha === "string" &&
        (pr as { head: { sha: string } }).head.sha.length > 0,
    );
    if (merged.length !== 1) return areas;
    const prHeadSha = merged[0]?.head.sha;
    if (!prHeadSha) return areas;

    const prCommit = (await fetchJson(
      fetchImpl,
      `${apiBase}/repos/${repository}/commits/${prHeadSha}`,
      token,
    )) as { commit?: { tree?: { sha?: unknown } } } | null;
    if (prCommit?.commit?.tree?.sha !== headTree) return areas;

    const checkRuns = await fetchAllCheckRuns(fetchImpl, apiBase, repository, prHeadSha, token);
    if (!checkRuns) return areas;

    const latestByName = new Map<string, CheckRunRecord>();
    for (const run of checkRuns) {
      if (run?.app?.slug !== "github-actions" || typeof run.name !== "string") continue;
      if (typeof run.id !== "number") return areas;
      const previous = latestByName.get(run.name);
      if (!previous || run.id > previous.id) latestByName.set(run.name, run);
    }

    const next = { ...areas };
    for (const area of ["app", "ios", "mac"] as const) {
      if (!next[area]) continue;
      const requiredNames = AREA_CHECK_RUNS[area];
      const allSucceeded = requiredNames.every((name) => {
        const latest = latestByName.get(name);
        return latest?.status === "completed" && latest?.conclusion === "success";
      });
      if (allSucceeded) next[area] = false;
    }
    return next;
  } catch {
    return areas;
  }
}

export async function changedAreas({
  event,
  base,
  cwd = process.cwd(),
  repository = process.env.GITHUB_REPOSITORY,
  token = process.env.GITHUB_TOKEN,
  apiUrl = process.env.GITHUB_API_URL || "https://api.github.com",
  fetchImpl = globalThis.fetch,
}: {
  event?: string | undefined;
  base?: string | undefined;
  cwd?: string | undefined;
  repository?: string | undefined;
  token?: string | undefined;
  apiUrl?: string | undefined;
  fetchImpl?: typeof globalThis.fetch | undefined;
}): Promise<Areas> {
  if (event !== "pull_request" && event !== "push") return EVERYTHING;
  // A pull request is checked out as its merge commit, whose first parent is the target branch.
  const from = event === "pull_request" ? "HEAD^1" : base;
  if (!from || /^0+$/.test(from)) return EVERYTHING;
  let changed: string;
  try {
    changed = git(cwd, "diff", "--name-only", "--no-renames", "-z", from, "HEAD");
  } catch {
    // A force push can leave the previous tip unfetchable.
    return EVERYTHING;
  }
  const files = changed.split("\0").filter(Boolean);
  const areas = classify(files);
  if (event !== "push") return areas;

  // On main, keep the server checks enabled unless the merged PR head has the exact same git tree
  // and every GitHub Actions check for that area already succeeded without CI workflow edits.
  const pushAreas = { ...areas, app: true };
  if (files.some(isPushReuseBlocked)) return pushAreas;
  return await pruneVerifiedPushAreas(pushAreas, { cwd, repository, token, apiUrl, fetchImpl });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const areas = await changedAreas({ event: process.env.EVENT_NAME, base: process.env.BASE });
  const lines = Object.entries(areas).map(([name, value]) => `${name}=${value}`);
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}
