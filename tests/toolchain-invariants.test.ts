import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM tool script without .d.ts
import { parsePnpmLock } from "../.agents/tools/check-all.mjs";
import { satisfiesEngine } from "../scripts/node-engine.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const REQUIRED_TSRS_PLATFORMS = [
  "@tsrs/darwin-arm64",
  "@tsrs/linux-x64-gnu",
  "@tsrs/linux-x64-musl",
  "@tsrs/linux-arm64-gnu",
  "@tsrs/linux-arm64-musl",
] as const;

interface ToolchainInputs {
  packageJson: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    engines?: { node?: string };
  };
  pnpmLockText: string;
  bunVersion: string;
  bunChecksums: Record<string, string>;
  nodeVersion: string;
  playwrightDigests: Record<string, string>;
  checksWorkflow: string;
}

function loadRepoToolchainInputs(): ToolchainInputs {
  const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8");
  return {
    packageJson: JSON.parse(read("package.json")),
    pnpmLockText: read("pnpm-lock.yaml"),
    bunVersion: read(".bun-version").trim(),
    bunChecksums: JSON.parse(read(".github/bun-checksums.json")),
    nodeVersion: read(".node-version").trim(),
    playwrightDigests: JSON.parse(read(".github/playwright-image-digests.json")),
    checksWorkflow: read(".github/workflows/checks.yml"),
  };
}

function validateToolchainInvariants(inputs: ToolchainInputs): string[] {
  const failures: string[] = [];
  const {
    packageJson,
    pnpmLockText,
    bunVersion,
    bunChecksums,
    nodeVersion,
    playwrightDigests,
    checksWorkflow,
  } = inputs;

  // 1. TypeScript 7.0.2 stays pinned in package.json for compiler comparisons and rollback.
  const tsVersion = packageJson.devDependencies?.typescript;
  if (tsVersion !== "7.0.2") {
    failures.push(
      `package.json devDependencies.typescript must remain "7.0.2", got ${JSON.stringify(tsVersion)}`,
    );
  }

  // 2. All 5 optional tsrs platform binaries stay present in pnpm-lock.yaml at the pinned tsrs version.
  const tsrsVersion = packageJson.devDependencies?.tsrs;
  const parsedLock = parsePnpmLock(pnpmLockText) as {
    packages: Record<string, { optional: boolean }>;
  };
  const lockPackageKeys = Object.keys(parsedLock.packages);
  if (!tsrsVersion) {
    failures.push("package.json devDependencies.tsrs is missing");
  } else {
    for (const pkg of REQUIRED_TSRS_PLATFORMS) {
      const expectedKey = `${pkg}@${tsrsVersion}`;
      if (!(expectedKey in parsedLock.packages)) {
        failures.push(`pnpm-lock.yaml is missing optional platform binary ${expectedKey}`);
      }
    }
  }

  // 3. oxlint-tsgolint must NOT be installed (tsrs-lint owns typeAware).
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const) {
    if (packageJson[field] && "oxlint-tsgolint" in packageJson[field]) {
      failures.push(`package.json ${field} must not include oxlint-tsgolint`);
    }
  }
  const lockedTsgolint = lockPackageKeys.filter(
    (key) => key === "oxlint-tsgolint" || key.startsWith("oxlint-tsgolint@"),
  );
  if (lockedTsgolint.length > 0) {
    failures.push(
      `pnpm-lock.yaml must not install oxlint-tsgolint (found: ${lockedTsgolint.join(", ")})`,
    );
  }

  // 4. Playwright Docker image tag/digest in checks.yml matches @playwright/test and playwright-image-digests.json.
  const pwVersion = packageJson.devDependencies?.["@playwright/test"];
  if (!pwVersion) {
    failures.push("package.json devDependencies.@playwright/test is missing");
  } else {
    const expectedDigest = playwrightDigests[pwVersion];
    if (!expectedDigest || !/^sha256:[0-9a-f]{64}$/.test(expectedDigest)) {
      failures.push(
        `.github/playwright-image-digests.json is missing a valid sha256 digest for @playwright/test ${pwVersion}`,
      );
    }
    const imageMatch = checksWorkflow.match(
      /image:\s*mcr\.microsoft\.com\/playwright:v([0-9.]+)-noble@(sha256:[0-9a-f]{64})/,
    );
    if (!imageMatch) {
      failures.push(
        ".github/workflows/checks.yml is missing a digest-pinned mcr.microsoft.com/playwright:vX.Y.Z-noble@sha256:... image",
      );
    } else {
      const [, workflowTagVersion, workflowDigest] = imageMatch;
      if (workflowTagVersion !== pwVersion) {
        failures.push(
          `.github/workflows/checks.yml Playwright tag v${workflowTagVersion}-noble does not match @playwright/test ${pwVersion}`,
        );
      }
      if (expectedDigest && workflowDigest !== expectedDigest) {
        failures.push(
          `.github/workflows/checks.yml Playwright digest ${workflowDigest} does not match .github/playwright-image-digests.json (${expectedDigest})`,
        );
      }
    }
  }

  // 5. .bun-version matches .github/bun-checksums.json.
  if (!/^\d+\.\d+\.\d+$/.test(bunVersion)) {
    failures.push(
      `.bun-version must be a pinned semver version, got ${JSON.stringify(bunVersion)}`,
    );
  } else {
    const checksum = bunChecksums[bunVersion];
    if (!checksum || !/^[0-9a-f]{64}$/.test(checksum)) {
      failures.push(
        `.github/bun-checksums.json is missing a valid SHA-256 checksum for Bun ${bunVersion}`,
      );
    }
  }

  // 6. .node-version satisfies package.json engines.node.
  const nodeRange = packageJson.engines?.node;
  if (!/^\d+\.\d+\.\d+$/.test(nodeVersion)) {
    failures.push(
      `.node-version must be a pinned semver version, got ${JSON.stringify(nodeVersion)}`,
    );
  } else if (!nodeRange) {
    failures.push("package.json engines.node is missing");
  } else {
    try {
      if (!satisfiesEngine(nodeVersion, nodeRange)) {
        failures.push(
          `.node-version (${nodeVersion}) does not satisfy package.json engines.node (${nodeRange})`,
        );
      }
    } catch (error) {
      failures.push(
        `package.json engines.node (${nodeRange}) is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return failures;
}

describe("toolchain and lockfile invariants", () => {
  it("passes all invariants on the real repository", () => {
    const inputs = loadRepoToolchainInputs();
    expect(validateToolchainInvariants(inputs)).toEqual([]);
  });

  it("catches every toolchain drift mode when mutated", () => {
    const base = loadRepoToolchainInputs();

    // Missing TypeScript 7.0.2 pin
    const wrongTs = structuredClone(base);
    wrongTs.packageJson.devDependencies = {
      ...wrongTs.packageJson.devDependencies,
      typescript: "5.8.0",
    };
    expect(validateToolchainInvariants(wrongTs)).toEqual([
      expect.stringContaining('devDependencies.typescript must remain "7.0.2"'),
    ]);

    // Dropped Linux tsrs binary from pnpm-lock.yaml
    const droppedLinuxTsrs = {
      ...base,
      pnpmLockText: base.pnpmLockText.replace(
        /'@tsrs\/linux-x64-musl@[^']+':/g,
        "'@tsrs/removed@0.0.0':",
      ),
    };
    expect(validateToolchainInvariants(droppedLinuxTsrs)).toEqual([
      expect.stringContaining("missing optional platform binary @tsrs/linux-x64-musl@"),
    ]);

    // Installed oxlint-tsgolint in package.json or lockfile packages
    const withTsgolintPkg = structuredClone(base);
    withTsgolintPkg.packageJson.devDependencies = {
      ...withTsgolintPkg.packageJson.devDependencies,
      "oxlint-tsgolint": "7.0.2007",
    };
    expect(validateToolchainInvariants(withTsgolintPkg)).toEqual([
      expect.stringContaining("must not include oxlint-tsgolint"),
    ]);

    const withTsgolintLock = {
      ...base,
      pnpmLockText: base.pnpmLockText.replace(
        "packages:\n",
        "packages:\n  oxlint-tsgolint@7.0.2007:\n    resolution: {integrity: sha512-x}\n",
      ),
    };
    expect(validateToolchainInvariants(withTsgolintLock)).toEqual([
      expect.stringContaining("must not install oxlint-tsgolint"),
    ]);

    // Playwright version / digest mismatch
    const wrongPlaywrightDigest = {
      ...base,
      checksWorkflow: base.checksWorkflow.replace(
        /playwright:v[0-9.]+-noble@sha256:[0-9a-f]{64}/,
        `playwright:v1.64.0-noble@sha256:${"0".repeat(64)}`,
      ),
    };
    const pwFailures = validateToolchainInvariants(wrongPlaywrightDigest);
    expect(pwFailures).toHaveLength(2);
    expect(pwFailures[0]).toContain("Playwright tag v1.64.0-noble does not match");
    expect(pwFailures[1]).toContain("Playwright digest sha256:0000");

    // Missing Bun checksum for .bun-version
    const missingBunChecksum = { ...base, bunVersion: "9.9.9" };
    expect(validateToolchainInvariants(missingBunChecksum)).toEqual([
      expect.stringContaining("missing a valid SHA-256 checksum for Bun 9.9.9"),
    ]);

    // .node-version outside engines.node
    const badNodeVersion = { ...base, nodeVersion: "22.0.0" };
    expect(validateToolchainInvariants(badNodeVersion)).toEqual([
      expect.stringContaining(".node-version (22.0.0) does not satisfy"),
    ]);
  });
});
