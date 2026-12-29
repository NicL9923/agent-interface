#!/usr/bin/env node
/**
 * Runs repo-wide pre-commit guards once against all staged paths including deletions and renames.
 * Formatters and linters stay in lint-staged, which only handles existing files.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const IOS_PROJECT_INPUT_RE =
  /^(?:ios\/.+\.swift|ios\/tools\/generate-project\.mjs|ios\/version\.json)$/;

export function stagedGuardsFor(paths) {
  const normalized = paths.map((p) => p.replaceAll("\\", "/")).filter(Boolean);
  const commands = [];
  if (normalized.some((p) => p.endsWith(".md"))) {
    commands.push({ label: "check:docs", argv: ["node", "scripts/check-doc-budget.mjs"] });
  }
  if (normalized.some((p) => IOS_PROJECT_INPUT_RE.test(p))) {
    commands.push({
      label: "ios:project",
      argv: ["node", "ios/tools/generate-project.mjs", "--check"],
    });
  }
  return commands;
}

export function listStagedPaths(cwd = process.cwd()) {
  const out = execFileSync(
    "git",
    ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=ACMRD", "-z"],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return out.split("\0").filter(Boolean);
}

export function runPreCommitGuards({
  cwd = process.cwd(),
  paths = listStagedPaths(cwd),
  spawnImpl = spawnSync,
} = {}) {
  for (const { label, argv } of stagedGuardsFor(paths)) {
    const result = spawnImpl(argv[0], argv.slice(1), { cwd, stdio: "inherit" });
    if (result.error) {
      console.error(`pre-commit guard (${label}) failed: ${result.error.message}`);
      return 1;
    }
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runPreCommitGuards());
}
