#!/usr/bin/env node
/**
 * Turns `pnpm audit --json` into the weekly audit's result: one open issue listing every advisory,
 * closed when there are none, and a failing exit only for high or critical ones.
 *
 *   node scripts/audit-report.mjs AUDIT.json
 *
 * Needs `gh` with permission to write issues (.github/workflows/audit.yml).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ISSUE_TITLE = "Dependency audit: open advisories";
const SEVERITIES = ["critical", "high", "moderate", "low", "info"];
const BLOCKING = new Set(["critical", "high"]);

/** The advisories in a report, worst first. Throws on anything else, such as a registry error. */
export function advisories(text) {
  const report = JSON.parse(text);
  const found = report?.advisories;
  if (typeof found !== "object" || found === null || !report.metadata?.vulnerabilities)
    throw new Error(`pnpm audit did not produce a report: ${text.slice(0, 300)}`);
  return Object.values(found).sort(
    (a, b) =>
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      a.module_name.localeCompare(b.module_name),
  );
}

export function issueBody(list) {
  const cell = (value) => String(value).replaceAll("|", "\\|");
  return [
    "Found by the weekly `pnpm audit --prod`. This issue is rewritten by each run and closed when nothing is left.",
    "",
    "| Severity | Package | Installed | Fixed in | Advisory |",
    "| --- | --- | --- | --- | --- |",
    ...list.map((item) => {
      const installed = [...new Set((item.findings ?? []).map((finding) => finding.version))];
      return `| ${item.severity} | ${cell(item.module_name)} | ${cell(installed.join(", "))} | ${cell(item.patched_versions)} | [${cell(item.title)}](${item.url}) |`;
    }),
    "",
  ].join("\n");
}

function gh(args, input) {
  return execFileSync("gh", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
}

/** The open issue an earlier run made. One a person opened under the same title is left alone. */
function openIssue() {
  const issues = JSON.parse(
    gh([
      "issue",
      "list",
      "--state",
      "open",
      "--author",
      "app/github-actions",
      "--search",
      `in:title "${ISSUE_TITLE}"`,
      "--json",
      "number,title",
    ]),
  );
  return issues.find((issue) => issue.title === ISSUE_TITLE)?.number;
}

function main(file) {
  const list = advisories(readFileSync(file, "utf8"));
  const number = openIssue();
  if (!list.length) {
    if (number) gh(["issue", "close", String(number), "--comment", "No advisories left."]);
    console.log("No advisories.");
    return 0;
  }
  const body = issueBody(list);
  if (number) gh(["issue", "edit", String(number), "--body-file", "-"], body);
  else gh(["issue", "create", "--title", ISSUE_TITLE, "--body-file", "-"], body);
  console.log(body);
  const blocking = list.filter((item) => BLOCKING.has(item.severity));
  if (!blocking.length) return 0;
  console.error(`${blocking.length} high or critical advisories.`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: audit-report.mjs AUDIT.json");
    process.exit(2);
  }
  process.exitCode = main(file);
}
