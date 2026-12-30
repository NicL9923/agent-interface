import { expect, it } from "vitest";
import { testReport } from "../../ios/tools/test-report.ts";

it("identifies a timeout from xcresult even if the test also printed a passing line", () => {
  const report = testReport({
    testNodes: [
      {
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
              { nodeType: "Test Case", name: "normal", durationInSeconds: 0.007, result: "Passed" },
              { nodeType: "Test Case", name: "disabled", result: "Skipped" },
            ],
          },
        ],
      },
    ],
  });
  expect(report.counts).toEqual({ Failed: 1, Passed: 1, Skipped: 1 });
  expect(report.cases).toEqual([
    { id: "Usage/testNewest()", durationMs: 60000, timedOut: true, result: "Failed" },
    { id: "normal", durationMs: 7, timedOut: false, result: "Passed" },
    { id: "disabled", durationMs: null, timedOut: false, result: "Skipped" },
  ]);
});
