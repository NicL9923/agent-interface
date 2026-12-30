import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM tool script without .d.ts
import { parsePnpmLock } from "../../.agents/tools/check-all.mjs";
import { satisfiesEngine } from "../../scripts/node-engine.ts";
import { ARCHIVES } from "../../scripts/pinned-bun.ts";

const REPO_ROOT = resolve(__dirname, "../..");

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

function readRepoFile(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function readPackageJson(): PackageJsonPins {
  return JSON.parse(readRepoFile("package.json")) as PackageJsonPins;
}

describe("repository version pin and cross-platform lockfile guards", () => {
  it("has a SHA-256 for every platform the pinned Bun is downloaded on", () => {
    const bunVersion = readRepoFile(".bun-version").trim();
    expect(bunVersion).toMatch(EXACT_SEMVER_RE);
    const checksums = JSON.parse(readRepoFile(".github/bun-checksums.json")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(checksums[bunVersion]).toEqual(
      Object.fromEntries(
        Object.keys(ARCHIVES).map((platform) => [platform, expect.stringMatching(SHA256_HEX_RE)]),
      ),
    );
  });

  it("aligns @playwright/test with .github/playwright-image-digests.json and .github/workflows/checks.yml", () => {
    const playwrightVersion = readPackageJson().devDependencies?.["@playwright/test"]?.trim();
    expect(playwrightVersion).toMatch(EXACT_SEMVER_RE);

    const digests = JSON.parse(readRepoFile(".github/playwright-image-digests.json")) as Record<
      string,
      unknown
    >;
    const digest = digests[playwrightVersion!];
    expect(digest).toEqual(expect.stringMatching(SHA256_DIGEST_RE));

    const expectedRef = `mcr.microsoft.com/playwright:v${playwrightVersion}-noble@${String(digest)}`;
    const foundRefs = readRepoFile(".github/workflows/checks.yml").match(PLAYWRIGHT_IMAGE_RE) ?? [];
    expect(foundRefs.length).toBeGreaterThan(0);
    expect(foundRefs).toEqual(foundRefs.map(() => expectedRef));
  });

  it("keeps .node-version within package.json engines.node", () => {
    const nodeVersion = readRepoFile(".node-version").trim();
    expect(nodeVersion).toMatch(EXACT_SEMVER_RE);
    const range = readPackageJson().engines?.node?.trim();
    expect(range).toEqual(expect.stringMatching(/\S/));
    expect(satisfiesEngine(nodeVersion, range!)).toBe(true);
  });

  it("keeps typescript available in devDependencies for compiler comparisons and rollback", () => {
    const tsVersion = readPackageJson().devDependencies?.typescript?.trim();
    expect(tsVersion).toEqual(expect.stringMatching(/\S/));
  });

  it("keeps all 5 cross-platform @tsrs/* optional binaries in pnpm-lock.yaml", () => {
    const tsrsVersion = readPackageJson().devDependencies?.tsrs?.trim();
    expect(tsrsVersion).toEqual(expect.stringMatching(/\S/));

    const parsedLock = parsePnpmLock(readRepoFile("pnpm-lock.yaml")) as {
      packages: Record<string, { optional: boolean }>;
    };
    for (const platformPkg of REQUIRED_TSRS_PLATFORMS) {
      const key = `${platformPkg}@${tsrsVersion}`;
      expect(parsedLock.packages[key], key).toEqual({ optional: true });
    }
  });
});
