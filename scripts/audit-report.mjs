#!/usr/bin/env node
/**
 * Turns `pnpm audit --json` into the weekly audit's result: one open issue listing every advisory,
 * closed when there are none, and a failing exit only for high or critical production ones.
 *
 *   node scripts/audit-report.mjs PROD_AUDIT.json [--dev DEV_AUDIT.json]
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

const advisoryKey = (item) =>
  item.id != null ? `id:${item.id}` : `${item.module_name}\0${item.title}\0${item.url}`;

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

/** Merges production and optional dev/build advisory lists, deduplicating shared advisories. */
export function mergeAdvisories(prodList, devList = []) {
  const merged = new Map();
  const add = (item, scope) => {
    const key = advisoryKey(item);
    const existing = merged.get(key);
    if (existing) {
      if (!existing.scopes.includes(scope)) existing.scopes.push(scope);
      const versions = new Set([
        ...(existing.findings ?? []).map((f) => f.version),
        ...(item.findings ?? []).map((f) => f.version),
      ]);
      existing.findings = [...versions].map((version) => ({ version }));
      return;
    }
    merged.set(key, { ...item, scopes: [scope] });
  };
  for (const item of prodList) add(item, "production");
  for (const item of devList) add(item, "dev");
  return [...merged.values()].sort(
    (a, b) =>
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      Number(b.scopes.includes("production")) - Number(a.scopes.includes("production")) ||
      a.module_name.localeCompare(b.module_name),
  );
}

export function issueBody(list, { includeScope = list.some((item) => item.scopes?.length) } = {}) {
  const cell = (value) => String(value).replaceAll("|", "\\|");
  const intro = includeScope
    ? "Found by the weekly `pnpm audit --prod` and `pnpm audit --dev`. High or critical production advisories fail the job. This issue is rewritten by each run and closed when nothing is left."
    : "Found by the weekly `pnpm audit --prod`. This issue is rewritten by each run and closed when nothing is left.";
  const header = includeScope
    ? "| Scope | Severity | Package | Installed | Fixed in | Advisory |"
    : "| Severity | Package | Installed | Fixed in | Advisory |";
  const divider = includeScope
    ? "| --- | --- | --- | --- | --- | --- |"
    : "| --- | --- | --- | --- | --- |";
  return [
    intro,
    "",
    header,
    divider,
    ...list.map((item) => {
      const installed = [...new Set((item.findings ?? []).map((finding) => finding.version))];
      const base = `| ${item.severity} | ${cell(item.module_name)} | ${cell(installed.join(", "))} | ${cell(item.patched_versions)} | [${cell(item.title)}](${item.url}) |`;
      return includeScope ? `| ${cell((item.scopes ?? ["production"]).join(", "))} ${base}` : base;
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

function main(prodFile, devFile) {
  const prodList = advisories(readFileSync(prodFile, "utf8"));
  const devList = devFile ? advisories(readFileSync(devFile, "utf8")) : [];
  const list = devFile ? mergeAdvisories(prodList, devList) : prodList;
  const number = openIssue();
  if (!list.length) {
    if (number) gh(["issue", "close", String(number), "--comment", "No advisories left."]);
    console.log("No advisories.");
    return 0;
  }
  const body = issueBody(list, { includeScope: Boolean(devFile) });
  if (number) gh(["issue", "edit", String(number), "--body-file", "-"], body);
  else gh(["issue", "create", "--title", ISSUE_TITLE, "--body-file", "-"], body);
  console.log(body);
  const blocking = prodList.filter((item) => BLOCKING.has(item.severity));
  if (!blocking.length) return 0;
  console.error(`${blocking.length} high or critical advisories.`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let prodFile;
  let devFile;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dev" && i + 1 < args.length) {
      devFile = args[++i];
    } else if (args[i].startsWith("--dev=")) {
      devFile = args[i].slice("--dev=".length);
    } else if (!prodFile && !args[i].startsWith("-")) {
      prodFile = args[i];
    } else {
      console.error("Usage: audit-report.mjs PROD_AUDIT.json [--dev DEV_AUDIT.json]");
      process.exit(2);
    }
  }
  if (!prodFile) {
    console.error("Usage: audit-report.mjs PROD_AUDIT.json [--dev DEV_AUDIT.json]");
    process.exit(2);
  }
  process.exitCode = main(prodFile, devFile);
}
