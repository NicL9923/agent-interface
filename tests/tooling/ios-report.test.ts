import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { testReport, writeTestReport } from "../../ios/tools/test-report.ts";

it("identifies a timeout from xcresult even if the test also printed a passing line", () => {
  const report = testReport(
    {
      testNodes: [
        {
          nodeType: "Test Bundle",
          name: "OtherTests",
          children: [{ nodeType: "Test Case", name: "outside", result: "Passed" }],
        },
        {
          nodeType: "Test Bundle",
          name: "AgentInterfaceTests.xctest",
          children: [
            {
              nodeType: "Test Suite",
              children: [
                {
                  nodeType: "Test Case",
                  nodeIdentifier: "Usage/testNewest()",
                  result: "Failed",
                  durationInSeconds: 60,
                  children: [
                    {
                      nodeType: "Failure Message",
                      name: "Test exceeded execution time allowance of 1 minute",
                    },
                  ],
                },
                {
                  nodeType: "Test Case",
                  name: "normal",
                  durationInSeconds: 0.007,
                  result: "Passed",
                },
                { nodeType: "Test Case", name: "disabled", result: "Skipped" },
              ],
            },
          ],
        },
      ],
    },
    "AgentInterfaceTests",
  );
  expect(report.counts).toEqual({ Failed: 1, Passed: 1, Skipped: 1 });
  expect(report.cases).toEqual([
    { id: "Usage/testNewest()", durationMs: 60000, timedOut: true, result: "Failed" },
    { id: "normal", durationMs: 7, timedOut: false, result: "Passed" },
    { id: "disabled", durationMs: null, timedOut: false, result: "Skipped" },
  ]);
});

it("keeps every case in JSON and shows timeouts first in the ten slowest cases", () => {
  const root = mkdtempSync(join(tmpdir(), "ios-timings-"));
  try {
    const step = join(root, "summary.md");
    const file = join(root, "reports", "timings.json");
    vi.stubEnv("GITHUB_STEP_SUMMARY", step);
    writeTestReport(
      {
        testNodes: [
          {
            nodeType: "Test Case",
            name: "timeout`bad",
            result: "Failed",
            durationInSeconds: 1,
            children: [
              { nodeType: "Failure Message", name: "Test exceeded execution time allowance" },
            ],
          },
          ...Array.from({ length: 16 }, (_, i) => ({
            nodeType: "Test Case",
            name: "test" + i,
            result: "Passed",
            durationInSeconds: i + 1,
          })),
        ],
      },
      file,
    );
    expect(JSON.parse(readFileSync(file, "utf8")).cases).toHaveLength(17);
    const list = readFileSync(step, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("- "));
    expect(list).toHaveLength(10);
    expect(list[0]).toContain("timeout_bad");
    expect(list[1]).toContain("test15");
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
