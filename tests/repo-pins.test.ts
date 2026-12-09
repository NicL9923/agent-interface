import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { satisfiesEngine } from "../scripts/node-engine.mjs";

const REPO_ROOT = resolve(__dirname, "..");

const REQUIRED_TSRS_PLATFORMS = [
  "@tsrs/darwin-arm64",
  "@tsrs/linux-x64-gnu",
  "@tsrs/linux-x64-musl",
  "@tsrs/linux-arm64-gnu",
  "@tsrs/linux-arm64-musl",
] as const;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const PLAYWRIGHT_IMAGE_RE = /mcr\.microsoft\.com\/playwright:\S+/g;

interface PackageJsonPins {
  devDependencies?: Record<string, string | undefined>;
  engines?: { node?: string };
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateTsrsLockfile(pkg: PackageJsonPins, lockfileText: string): void {
  const tsrsVersion = pkg.devDependencies?.tsrs?.trim();
  if (!tsrsVersion) {
    throw new Error("package.json is missing devDependencies.tsrs.");
  }
  const typescriptVersion = pkg.devDependencies?.typescript?.trim();
  if (!typescriptVersion) {
    throw new Error(
      "package.json is missing devDependencies.typescript (keep TypeScript available for compiler comparisons and rollback).",
    );
  }
  const missing: string[] = [];
  for (const platformPkg of REQUIRED_TSRS_PLATFORMS) {
    const entryRe = new RegExp(
      `^  ['"]?${escapeRegex(platformPkg)}@${escapeRegex(tsrsVersion)}['"]?:\\r?\\n    resolution:`,
      "m",
    );
    if (!entryRe.test(lockfileText)) {
      missing.push(`${platformPkg}@${tsrsVersion}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `pnpm-lock.yaml is missing cross-platform tsrs packages (${missing.join(", ")}). Regenerate pnpm-lock.yaml without dropping Linux or macOS optional binaries.`,
    );
  }
}

function validateBunPin(
  bunVersionRaw: string,
  checksums: Record<string, unknown> | null | undefined,
): void {
  const bunVersion = bunVersionRaw.trim();
  if (!EXACT_SEMVER_RE.test(bunVersion)) {
    throw new Error(`.bun-version must contain an exact semver version, got "${bunVersion}".`);
  }
  if (!checksums || typeof checksums !== "object" || Array.isArray(checksums)) {
    throw new Error(".github/bun-checksums.json must be a JSON object.");
  }
  const digest = checksums[bunVersion];
  if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest)) {
    throw new Error(
      `.github/bun-checksums.json is missing a valid 64-hex SHA-256 checksum for Bun ${bunVersion}.`,
    );
  }
}

function validatePlaywrightPin(
  pkg: PackageJsonPins,
  digests: Record<string, unknown> | null | undefined,
  checksWorkflowText: string,
): void {
  const playwrightVersion = pkg.devDependencies?.["@playwright/test"]?.trim();
  if (!playwrightVersion || !EXACT_SEMVER_RE.test(playwrightVersion)) {
    throw new Error(
      `package.json devDependencies["@playwright/test"] must be an exact semver version, got "${playwrightVersion ?? ""}".`,
    );
  }
  if (!digests || typeof digests !== "object" || Array.isArray(digests)) {
    throw new Error(".github/playwright-image-digests.json must be a JSON object.");
  }
  const digest = digests[playwrightVersion];
  if (typeof digest !== "string" || !SHA256_DIGEST_RE.test(digest)) {
    throw new Error(
      `.github/playwright-image-digests.json is missing a valid sha256 digest for @playwright/test ${playwrightVersion}.`,
    );
  }
  const expectedRef = `mcr.microsoft.com/playwright:v${playwrightVersion}-noble@${digest}`;
  const foundRefs = checksWorkflowText.match(PLAYWRIGHT_IMAGE_RE) ?? [];
  if (foundRefs.length === 0) {
    throw new Error(`.github/workflows/checks.yml does not reference ${expectedRef}.`);
  }
  const mismatched = foundRefs.filter((ref) => ref !== expectedRef);
  if (mismatched.length > 0) {
    throw new Error(
      `.github/workflows/checks.yml Playwright image (${mismatched.join(", ")}) does not match ${expectedRef}.`,
    );
  }
}

function validateNodePin(nodeVersionRaw: string, pkg: PackageJsonPins): void {
  const nodeVersion = nodeVersionRaw.trim();
  if (!EXACT_SEMVER_RE.test(nodeVersion)) {
    throw new Error(`.node-version must contain an exact semver version, got "${nodeVersion}".`);
  }
  const range = pkg.engines?.node?.trim();
  if (!range) {
    throw new Error("package.json is missing engines.node.");
  }
  if (!satisfiesEngine(nodeVersion, range)) {
    throw new Error(
      `.node-version (${nodeVersion}) does not satisfy package.json engines.node (${range}).`,
    );
  }
}

describe("repository version pin and cross-platform lockfile guards", () => {
  it("verifies real repo pins, checksums, digests, Node engine, and cross-platform @tsrs/* lockfile entries", () => {
    const pkg = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    ) as PackageJsonPins;
    const lockfile = readFileSync(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
    const bunVersion = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8");
    const bunChecksums = JSON.parse(
      readFileSync(join(REPO_ROOT, ".github/bun-checksums.json"), "utf8"),
    ) as Record<string, unknown>;
    const playwrightDigests = JSON.parse(
      readFileSync(join(REPO_ROOT, ".github/playwright-image-digests.json"), "utf8"),
    ) as Record<string, unknown>;
    const checksWorkflow = readFileSync(join(REPO_ROOT, ".github/workflows/checks.yml"), "utf8");
    const nodeVersion = readFileSync(join(REPO_ROOT, ".node-version"), "utf8");

    expect(() => validateTsrsLockfile(pkg, lockfile)).not.toThrow();
    expect(() => validateBunPin(bunVersion, bunChecksums)).not.toThrow();
    expect(() => validatePlaywrightPin(pkg, playwrightDigests, checksWorkflow)).not.toThrow();
    expect(() => validateNodePin(nodeVersion, pkg)).not.toThrow();
  });

  it("rejects missing or version-mismatched @tsrs/* lockfile entries and missing typescript fallback", () => {
    const version = "0.25.0-ts7.1.0-beta";
    const fullLockfile = REQUIRED_TSRS_PLATFORMS.map(
      (pkg) => `  '${pkg}@${version}':\n    resolution: {integrity: sha512-test}\n`,
    ).join("\n");
    const validPkg: PackageJsonPins = {
      devDependencies: { tsrs: version, typescript: "7.0.2" },
    };

    expect(() => validateTsrsLockfile(validPkg, fullLockfile)).not.toThrow();

    expect(() =>
      validateTsrsLockfile({ devDependencies: { typescript: "7.0.2" } }, fullLockfile),
    ).toThrow(/missing devDependencies\.tsrs/);

    expect(() =>
      validateTsrsLockfile({ devDependencies: { tsrs: version } }, fullLockfile),
    ).toThrow(/missing devDependencies\.typescript/);

    for (const dropped of REQUIRED_TSRS_PLATFORMS) {
      const partial = REQUIRED_TSRS_PLATFORMS.filter((pkg) => pkg !== dropped)
        .map((pkg) => `  '${pkg}@${version}':\n    resolution: {integrity: sha512-test}\n`)
        .join("\n");
      expect(() => validateTsrsLockfile(validPkg, partial), dropped).toThrow(
        new RegExp(`${escapeRegex(dropped)}@${escapeRegex(version)}`),
      );
    }

    expect(() =>
      validateTsrsLockfile(
        { devDependencies: { tsrs: "0.26.0-ts7.2.0", typescript: "7.0.2" } },
        fullLockfile,
      ),
    ).toThrow(/@tsrs\/linux-x64-gnu@0\.26\.0-ts7\.2\.0/);
  });

  it("rejects missing, empty, or malformed Bun checksums", () => {
    const validSha = "a".repeat(64);
    expect(() => validateBunPin("1.4.5\n", { "1.4.5": validSha })).not.toThrow();

    expect(() => validateBunPin(" ", { "1.4.5": validSha })).toThrow(
      /\.bun-version must contain an exact semver version/,
    );
    expect(() => validateBunPin("1.4.6", { "1.4.5": validSha })).toThrow(
      /missing a valid 64-hex SHA-256 checksum for Bun 1\.4\.6/,
    );
    for (const badDigest of ["", "a".repeat(63), "A".repeat(64), "z".repeat(64), null]) {
      expect(() => validateBunPin("1.4.5", { "1.4.5": badDigest })).toThrow(
        /missing a valid 64-hex SHA-256 checksum for Bun 1\.4\.5/,
      );
    }
  });

  it("rejects mismatched Playwright versions, malformed digests, or stale checks.yml image refs", () => {
    const digest = `sha256:${"b".repeat(64)}`;
    const pkg: PackageJsonPins = { devDependencies: { "@playwright/test": "1.65.0" } };
    const digests = { "1.65.0": digest };
    const workflow = `container:\n  image: mcr.microsoft.com/playwright:v1.65.0-noble@${digest}\n`;

    expect(() => validatePlaywrightPin(pkg, digests, workflow)).not.toThrow();

    expect(() => validatePlaywrightPin({ devDependencies: {} }, digests, workflow)).toThrow(
      /@playwright\/test.*exact semver/,
    );

    expect(() => validatePlaywrightPin(pkg, { "1.64.0": digest }, workflow)).toThrow(
      /missing a valid sha256 digest for @playwright\/test 1\.65\.0/,
    );

    expect(() => validatePlaywrightPin(pkg, { "1.65.0": "b".repeat(64) }, workflow)).toThrow(
      /missing a valid sha256 digest/,
    );

    expect(() =>
      validatePlaywrightPin(pkg, digests, "jobs:\n  browser:\n    runs-on: ubuntu-latest\n"),
    ).toThrow(/does not reference mcr\.microsoft\.com\/playwright:v1\.65\.0-noble/);

    const staleTagWorkflow = `image: mcr.microsoft.com/playwright:v1.64.0-noble@${digest}`;
    expect(() => validatePlaywrightPin(pkg, digests, staleTagWorkflow)).toThrow(
      /does not match mcr\.microsoft\.com\/playwright:v1\.65\.0-noble/,
    );

    const staleDigestWorkflow = `image: mcr.microsoft.com/playwright:v1.65.0-noble@sha256:${"c".repeat(64)}`;
    expect(() => validatePlaywrightPin(pkg, digests, staleDigestWorkflow)).toThrow(
      /does not match mcr\.microsoft\.com\/playwright:v1\.65\.0-noble/,
    );
  });

  it("rejects .node-version outside package.json engines.node or unsupported engine ranges", () => {
    const pkg: PackageJsonPins = { engines: { node: "^24.22.2 || ^26.13.0" } };
    expect(() => validateNodePin("24.22.2\n", pkg)).not.toThrow();
    expect(() => validateNodePin("26.13.1", pkg)).not.toThrow();

    expect(() => validateNodePin("24.22.1", pkg)).toThrow(/does not satisfy/);
    expect(() => validateNodePin("25.0.0", pkg)).toThrow(/does not satisfy/);
    expect(() => validateNodePin("not-a-version", pkg)).toThrow(/exact semver/);
    expect(() => validateNodePin("24.22.2", {})).toThrow(/missing engines\.node/);
    expect(() => validateNodePin("24.22.2", { engines: { node: ">=24.0.0" } })).toThrow(
      /only understands \^MAJOR\.MINOR\.PATCH/,
    );
  });
});
