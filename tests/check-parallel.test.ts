import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../scripts/check-parallel.mjs", import.meta.url));

describe("scripts/check-parallel.mjs", () => {
  let tmp: string;
  let binDir: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "wildbots-check-parallel-"));
    binDir = join(tmp, "bin");
    mkdirSync(binDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function installFakePnpm(scriptBody: string): NodeJS.ProcessEnv {
    const pnpmPath = join(binDir, "pnpm");
    writeFileSync(pnpmPath, `#!/usr/bin/env bash\n${scriptBody}\n`, "utf8");
    chmodSync(pnpmPath, 0o755);
    return {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    };
  }

  it("buffers passing output and prints a concise summary table when all checks pass", () => {
    const env = installFakePnpm(`
echo "noisy stdout from $2"
echo "noisy stderr from $2" >&2
exit 0
`);
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Check");
    expect(result.stdout).toContain("Status");
    expect(result.stdout).toContain("Duration");
    for (const name of [
      "lint",
      "format:check",
      "typecheck",
      "build:client",
      "test",
      "check:docs",
    ]) {
      expect(result.stdout).toMatch(new RegExp(`${name}\\s+PASS\\s+\\d+\\.\\d{2}s`));
    }
    expect(result.stdout).toContain("All 6 checks passed in ");
    expect(result.stdout).not.toContain("noisy stdout from");
    expect(result.stderr).toBe("");
  });

  it("dumps full buffered output only for failing checks and exits non-zero", () => {
    const env = installFakePnpm(`
case "$2" in
  lint)
    echo "lint warning detail" >&2
    echo "lint stdout detail"
    exit 1
    ;;
  typecheck)
    exit 2
    ;;
  *)
    echo "quiet passing output from $2"
    exit 0
    ;;
esac
`);
    const result = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/lint\s+FAIL\s+\d+\.\d{2}s/);
    expect(result.stdout).toMatch(/typecheck\s+FAIL\s+\d+\.\d{2}s/);
    expect(result.stdout).toMatch(/format:check\s+PASS\s+\d+\.\d{2}s/);
    expect(result.stdout).toContain("2 of 6 checks failed: lint, typecheck.");
    expect(result.stdout).not.toContain("quiet passing output from");

    expect(result.stderr).toContain("--- FAIL: lint (exit 1,");
    expect(result.stderr).toContain("lint warning detail");
    expect(result.stderr).toContain("lint stdout detail");
    expect(result.stderr).toContain("--- END: lint ---");
    expect(result.stderr).toContain("--- FAIL: typecheck (exit 2,");
    expect(result.stderr).toContain("(no output)");
    expect(result.stderr).not.toContain("quiet passing output from");
  });

  it("reports spawn failures cleanly when pnpm is missing from PATH", () => {
    const result = spawnSync(process.execPath, [SCRIPT], {
      env: { PATH: "" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("6 of 6 checks failed:");
    // Node names the error code; Bun says the same in words.
    expect(result.stderr).toMatch(/ENOENT|Executable not found/);
  });
});
