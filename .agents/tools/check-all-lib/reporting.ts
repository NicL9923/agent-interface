/**
 * Human-readable summary formatting and machine summary output helpers.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  COUNTED,
  formatSeconds,
  type BaselineComparison,
  type CheckResultRecord,
  type MachineSummary,
  type StructuredTestCounts,
} from "./types.ts";

export function formatCounts(
  check: string,
  counts: StructuredTestCounts,
  report?: CheckResultRecord["report"],
): string {
  if (
    report &&
    report.kind !== null &&
    (report.completeness === "missing" || report.completeness === "invalid")
  ) {
    return `(${report.completeness} report)`;
  }

  if (!Object.keys(counts).length)
    return COUNTED.has(check.split(":")[0] ?? check) ? "(no counts)" : "-";
  if (check === "test") {
    const parts: string[] = [];
    if ("files" in counts && counts.files !== undefined) parts.push(`${counts.files} files`);
    if ("tests" in counts && counts.tests !== undefined) parts.push(`${counts.tests} tests`);
    if (counts.errors) parts.push(`${counts.errors} errors`);
    if (counts.tests_failed) parts.push(`${counts.tests_failed} failed`);
    if (counts.tests_skipped) parts.push(`${counts.tests_skipped} skipped`);
    else if (counts.files_skipped) parts.push(`${counts.files_skipped} files skipped`);
    if (report?.completeness === "partial") parts.push("partial");
    return parts.join(", ");
  }
  if (check === "build") return `${counts.modules} modules`;
  if (check.startsWith("e2e")) {
    const parts = [`${counts.tests} tests`];
    if (counts.failed) parts.push(`${counts.failed} failed`);
    if (counts.flaky) parts.push(`${counts.flaky} flaky`);
    if (counts.skipped) parts.push(`${counts.skipped} skipped`);
    if (report?.completeness === "partial") parts.push("partial");
    return parts.join(", ");
  }
  return "-";
}

export function renderSummary(
  results: readonly CheckResultRecord[],
  warnings: readonly string[],
  {
    wallSeconds,
    comparison,
  }: { wallSeconds?: number | undefined; comparison?: BaselineComparison | null | undefined } = {},
): string {
  const lines: string[] = [];
  const header = ["check", "result", "queued", "run", "counts"];
  const rows = results.map((r) => [
    r.name,
    r.status.toUpperCase() === "PASS" ? "pass" : r.status.toUpperCase(),
    r.queued >= 0.05 ? formatSeconds(r.queued) : "-",
    r.seconds > 0 ? formatSeconds(r.seconds) : "-",
    formatCounts(r.name, r.counts, r.report),
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => (row[i] ?? "").length)),
  );
  const fmt = (cols: readonly string[]): string =>
    cols
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  lines.push(fmt(header));
  for (const row of rows) lines.push(fmt(row));
  lines.push("");
  const totalQueued = results.reduce((acc, r) => acc + r.queued, 0);
  const elapsedSec =
    typeof wallSeconds === "number" && Number.isFinite(wallSeconds)
      ? wallSeconds
      : results.reduce((acc, r) => acc + r.seconds, 0);
  const timingLabel =
    totalQueued >= 0.05
      ? `${formatSeconds(elapsedSec)} wall, ${formatSeconds(totalQueued)} queued for heavy slots`
      : `${formatSeconds(elapsedSec)} wall`;
  const hardFailed = results.filter((r) => r.status !== "pass" && r.status !== "skipped");
  const skipped = results.filter((r) => r.status === "skipped");
  if (!hardFailed.length && !skipped.length) {
    lines.push(`All ${results.length} checks passed (${timingLabel})`);
  } else if (!hardFailed.length) {
    const passedCount = results.length - skipped.length;
    lines.push(`All ${passedCount} run checks passed, ${skipped.length} skipped (${timingLabel})`);
  } else {
    const failed = results.filter((r) => r.status !== "pass");
    lines.push(`FAILED: ${failed.map((r) => r.name).join(", ")} (${timingLabel})`);
  }
  const seenWarnings = new Set<string>();
  for (const w of warnings) {
    if (seenWarnings.has(w)) continue;
    seenWarnings.add(w);
    lines.push(w.startsWith("advisory:") ? w : `warning: ${w}`);
  }
  if (comparison) {
    for (const advisory of comparison.advisories) {
      const line = `advisory: ${advisory.message}`;
      if (seenWarnings.has(line)) continue;
      seenWarnings.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}

export function writeMachineSummary(path: string, summary: MachineSummary): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
}
