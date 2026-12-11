// What a TestFlight build is made of, apart from its build number, so `publish-ios.mjs` can refuse to
// archive or upload a build whose shipped inputs already went to Apple under an earlier number.
// A build number bump alone would otherwise pass every other gate and spend an upload, a processing
// slot and a tester notification on an identical app.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const project = "ios/AgentInterface.xcodeproj/project.pbxproj";
const versionFile = "ios/version.json";

const git = (repo, args) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

// Never in the archive: tests, docs, and the two files that carry the build number, which are
// hashed below with the number masked.
export const outsideBuild = (path) =>
  path === versionFile ||
  path === project ||
  path.endsWith(".md") ||
  /^ios\/AgentInterface(UI)?Tests\//.test(path);

/** SHA-256 over every shipped iOS input at `commit`, with CURRENT_PROJECT_VERSION masked. */
export function buildFingerprint(repo, commit = "HEAD") {
  const hash = createHash("sha256");
  // Mode, blob hash and path per file: a content, rename or executable-bit change all differ.
  const entries = git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", "ios"])
    .split("\0")
    .filter(Boolean)
    .filter((entry) => !outsideBuild(entry.slice(entry.indexOf("\t") + 1)));
  for (const entry of entries) hash.update(`${entry}\0`);
  hash.update(
    git(repo, ["show", `${commit}:${project}`]).replace(
      /CURRENT_PROJECT_VERSION = "?\d+"?;/g,
      "CURRENT_PROJECT_VERSION = BUILD;",
    ),
  );
  const { MARKETING_VERSION: version } = JSON.parse(
    git(repo, ["show", `${commit}:${versionFile}`]),
  );
  hash.update(`\0MARKETING_VERSION=${version}`);
  return hash.digest("hex");
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/**
 * Earlier releases in `scratch` built from `fingerprint` that reached Apple: an upload attempted or
 * finished, or a distribution. `except` names this release's own directory (`VERSION-BUILD`).
 */
export function shippedWithFingerprint(scratch, fingerprint, except) {
  if (!existsSync(scratch)) return [];
  const found = [];
  for (const name of readdirSync(scratch).sort()) {
    if (name === except) continue;
    const release = readJson(join(scratch, name, "release.json"));
    if (!release || release.fingerprint !== fingerprint || !release.uploadAttemptedAt) continue;
    const distributed = existsSync(join(scratch, name, "distributed.json"));
    found.push({
      version: release.version,
      build: release.build,
      commit: release.commit,
      state: distributed ? "distributed" : release.uploadedAt ? "uploaded" : "upload attempted",
    });
  }
  return found;
}

/**
 * Refuses a release identical to one already sent to Apple, naming it and the override. With `force`
 * it warns instead, and returns the matches so the receipt can record the override.
 */
export function requireChangedBuild(
  scratch,
  fingerprint,
  except,
  { force = false, warn = console.warn } = {},
) {
  const matches = shippedWithFingerprint(scratch, fingerprint, except);
  if (matches.length === 0) return matches;
  const names = matches
    .map(
      (match) =>
        `${match.version} (${match.build}) ${match.state} from ${match.commit?.slice(0, 12) ?? "an unknown commit"}`,
    )
    .join(", ");
  const reason = `The shipped iOS inputs are identical to ${names}: only the build number changed, so this upload would be a no-op for testers.`;
  if (!force)
    throw new Error(
      `${reason} Commit the app change you meant to ship, or pass --force to send the same app again on purpose.`,
    );
  warn(`Warning: ${reason} Continuing because --force was passed.`);
  return matches;
}
