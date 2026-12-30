/** scripts/audit-report.mjs against a fake `gh`: what fails the weekly job and what the issue does. */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/audit-report.mjs", import.meta.url));
const TITLE = "Dependency audit: open advisories";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wildbots-audit-"));
  writeFileSync(
    join(dir, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const body = args.includes("--body-file") ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify({ args, body }) + "\\n");
if (args[1] === "list") console.log(process.env.OPEN_ISSUES || "[]");
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const advisory = (module_name: string, severity: string) => ({
  module_name,
  severity,
  title: `${module_name}: a | b`,
  patched_versions: ">=2.0.0",
  url: `https://example.test/${module_name}`,
  findings: [{ version: "1.0.0" }, { version: "1.0.0" }],
});
const report = (...list: ReturnType<typeof advisory>[]) =>
  JSON.stringify({
    advisories: Object.fromEntries(list.map((item, index) => [index, item])),
    metadata: { vulnerabilities: {} },
  });

function audit(input: string, openIssues: unknown[] = []) {
  const file = join(dir, "audit.json");
  writeFileSync(file, input);
  const result = spawnSync(process.execPath, [SCRIPT, file], {
    env: { PATH: `${dir}${delimiter}/usr/bin:/bin`, OPEN_ISSUES: JSON.stringify(openIssues) },
    encoding: "utf8",
  });
  const log = join(dir, "calls.log");
  const calls = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; body: string })
    : [];
  const writes = calls.filter((call) => call.args[1] !== "list");
  return { ...result, calls, writes };
}

it("files an issue without failing when nothing is high or critical", () => {
  const result = audit(report(advisory("semver", "moderate"), advisory("minimatch", "low")));
  expect(result.status, result.stderr).toBe(0);
  expect(result.writes.map((call) => call.args)).toEqual([
    ["issue", "create", "--title", TITLE, "--body-file", "-"],
  ]);
  expect(result.writes[0]!.body).toContain(
    "| moderate | semver | 1.0.0 | >=2.0.0 | [semver: a \\| b](https://example.test/semver) |",
  );
});

it.each(["high", "critical"])("fails for a %s advisory and lists it first", (severity) => {
  const result = audit(report(advisory("semver", "low"), advisory("ws", severity)));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("1 high or critical advisories.");
  const { body } = result.writes[0]!;
  expect(body.indexOf("| ws |")).toBeLessThan(body.indexOf("| semver |"));
});

it("rewrites the issue an earlier run opened, and only that one", () => {
  const result = audit(report(advisory("semver", "low")), [
    { number: 3, title: `${TITLE} (old)` },
    { number: 7, title: TITLE },
  ]);
  expect(result.writes.map((call) => call.args)).toEqual([
    ["issue", "edit", "7", "--body-file", "-"],
  ]);
  expect(result.calls[0]!.args).toContain("app/github-actions");
});

it("closes the issue once nothing is left", () => {
  const result = audit(report(), [{ number: 7, title: TITLE }]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.writes.map((call) => call.args)).toEqual([
    ["issue", "close", "7", "--comment", "No advisories left."],
  ]);
});

it.each(["", '{"error":{"code":"ERR_PNPM_AUDIT_BAD_RESPONSE"}}'])(
  "fails, and touches no issue, when the audit did not run: %j",
  (output) => {
    const result = audit(output, [{ number: 7, title: TITLE }]);
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([]);
  },
);

it("merges production and dev reports, labels duplicates, keeps prod-only blocking gate, and aborts on dev registry error", () => {
  const prodFile = join(dir, "audit-prod.json");
  const devFile = join(dir, "audit-dev.json");
  const runDual = (prodJson: string, devJson: string, openIssues: unknown[] = []) => {
    writeFileSync(prodFile, prodJson);
    writeFileSync(devFile, devJson);
    const log = join(dir, "calls.log");
    rmSync(log, { force: true });
    const result = spawnSync(process.execPath, [SCRIPT, prodFile, "--dev", devFile], {
      env: { PATH: `${dir}${delimiter}/usr/bin:/bin`, OPEN_ISSUES: JSON.stringify(openIssues) },
      encoding: "utf8",
    });
    const calls = existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { args: string[]; body: string })
      : [];
    return { ...result, calls, writes: calls.filter((c) => c.args[1] !== "list") };
  };

  // Dev-only high advisory is reported, labeled dev, and does NOT fail the production gate.
  const shared = { ...advisory("shared-pkg", "moderate"), id: 101 };
  const devHigh = { ...advisory("build-only", "high"), id: 202 };
  const merged = runDual(report(shared), report(shared, devHigh));
  expect(merged.status, merged.stderr).toBe(0);
  const body = merged.writes[0]!.body;
  expect(body).toContain("| dev | high | build-only |");
  expect(body).toContain("| production, dev | moderate | shared-pkg |");
  expect(body.split("\n").filter((line) => line.includes("shared-pkg"))).toHaveLength(1);

  const noId = (item: ReturnType<typeof advisory>) => ({ ...item, id: null });
  const noIds = runDual(report(noId(shared)), report(noId(devHigh)));
  expect(noIds.writes[0]!.body).toContain("shared-pkg");
  expect(noIds.writes[0]!.body).toContain("build-only");
  // Temporary registry failure in --dev fails without modifying any issue.
  const failed = runDual(report(), '{"error":{"code":"ERR_PNPM_AUDIT_BAD_RESPONSE"}}', [
    { number: 7, title: TITLE },
  ]);
  expect(failed.status).not.toBe(0);
  expect(failed.calls).toEqual([]);
});
