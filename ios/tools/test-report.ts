import { dirname } from "node:path";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";

type Case = { id: string; result: string; durationMs: number | null; timedOut: boolean };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isTargetBundle(
  node: { nodeType?: unknown; name?: unknown },
  target: string,
): boolean {
  const type = typeof node.nodeType === "string" ? node.nodeType.toLowerCase() : "";
  if (!type.includes("bundle")) return true;
  return node.name === target || node.name === `${target}.xctest`;
}

export function testReport(payload: unknown, target?: string) {
  const cases: Case[] = [];
  function visit(value: unknown) {
    if (!record(value) || (target && !isTargetBundle(value, target))) return;
    const children: unknown[] = Array.isArray(value.children) ? value.children : [];
    if (value.nodeType !== "Test Case") return children.forEach(visit);
    const seconds = value.durationInSeconds;
    const id = value.nodeIdentifier ?? value.name;
    cases.push({
      id: typeof id === "string" ? id : "unknown",
      result: typeof value.result === "string" ? value.result : "Unknown",
      durationMs:
        typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
          ? Math.round(seconds * 1000)
          : null,
      timedOut: children.some(
        (child) =>
          record(child) &&
          child.nodeType === "Failure Message" &&
          typeof child.name === "string" &&
          child.name.includes("exceeded execution time allowance"),
      ),
    });
  }
  if (record(payload) && Array.isArray(payload.testNodes)) payload.testNodes.forEach(visit);
  const counts: Record<string, number> = Object.create(null);
  for (const item of cases) counts[item.result] = (counts[item.result] ?? 0) + 1;
  return { schemaVersion: 1, runner: "xcresult", counts, cases };
}

export function writeTestReport(payload: unknown, destination: string, target?: string) {
  const report = testReport(payload, target);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, JSON.stringify(report) + "\n");
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const slow = report.cases
    .filter((c) => c.timedOut || (c.durationMs ?? 0) >= 5000)
    .sort(
      (a, b) =>
        Number(b.timedOut) - Number(a.timedOut) || (b.durationMs ?? 0) - (a.durationMs ?? 0),
    );
  const lines = [
    "### iOS unit tests",
    "",
    Object.entries(report.counts)
      .map(([status, n]) => n + " " + status)
      .join(", ") || "No cases reported",
    "",
    ...slow
      .slice(0, 10)
      .map(
        (c) =>
          "- " +
          (c.timedOut ? "Timeout • " : "") +
          "`" +
          c.id.replace(/[^\w./()]/g, "_") +
          "` " +
          (c.durationMs === null ? "" : c.durationMs + "ms"),
      ),
  ];
  appendFileSync(summary, lines.join("\n") + "\n");
}
