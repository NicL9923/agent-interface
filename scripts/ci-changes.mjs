#!/usr/bin/env node
/**
 * Which areas a CI run touches, so `.github/workflows/checks.yml` can skip jobs without skipping
 * its required summary check. The Node job is not gated here: it always runs.
 *
 *   EVENT_NAME=pull_request|push|... [BASE=<commit>] node scripts/ci-changes.mjs
 *
 * Writes `app`, `ios` and `mac` to GITHUB_OUTPUT. When it cannot tell what changed, it says all.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EVERYTHING = Object.freeze({ app: true, ios: true, mac: true });

/** Files outside `ios/` that a Swift test reads, so changing one can break the iOS job. */
export const IOS_INPUTS_OUTSIDE_IOS = Object.freeze(["src/shared/computer-help.json"]);

/** The server bundle reads this one Mac file, so a version bump alone still needs the app jobs. */
const APP_INPUTS_IN_MAC = "mac/version.json";

/** The CI definition itself: a change to it is tried on every job. */
const CI_FILES = new Set([".github/workflows/checks.yml", "scripts/ci-changes.mjs"]);

export function classify(files) {
  if (files.some((file) => CI_FILES.has(file))) return EVERYTHING;
  const docs = (file) => file.startsWith("docs/") || /^[^/]+\.md$/.test(file);
  return {
    // The web client, server and tooling: what the Bun and browser jobs check.
    app: files.some(
      (file) => file === APP_INPUTS_IN_MAC || (!docs(file) && !/^(ios|mac)\//.test(file)),
    ),
    ios: files.some(
      (file) =>
        file.startsWith("ios/") ||
        file === ".github/workflows/ios.yml" ||
        IOS_INPUTS_OUTSIDE_IOS.includes(file),
    ),
    mac: files.some((file) => file.startsWith("mac/") || file === ".github/workflows/mac.yml"),
  };
}

export function changedAreas({ event, base, cwd = process.cwd() }) {
  if (event !== "pull_request" && event !== "push") return EVERYTHING;
  // A pull request is checked out as its merge commit, whose first parent is the target branch.
  const from = event === "pull_request" ? "HEAD^1" : base;
  if (!from || /^0+$/.test(from)) return EVERYTHING;
  let changed;
  try {
    changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", from, "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
  } catch {
    // A force push can leave the previous tip unfetchable.
    return EVERYTHING;
  }
  const areas = classify(changed.split("\0").filter(Boolean));
  // Every commit on main gets the server checks, because scripts/deploy.ts reads their result for
  // the exact commit it deploys, and an earlier push's run may have failed.
  return event === "push" ? { ...areas, app: true } : areas;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const areas = changedAreas({ event: process.env.EVENT_NAME, base: process.env.BASE });
  const lines = Object.entries(areas).map(([name, value]) => `${name}=${value}`);
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}
