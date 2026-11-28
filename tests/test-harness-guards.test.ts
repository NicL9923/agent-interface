import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { satisfiesEngine } from "../scripts/node-engine.mjs";
import { quietConsoleErrors, takeActWarnings } from "./act-guard";

describe("act warning guard", () => {
  it("keeps act warnings from a quieted console for the guard, and nothing else", () => {
    const error = quietConsoleErrors();
    try {
      console.error("An update to %s inside a test was not wrapped in act(...).", "Home");
      console.error("The boundary caught: %s", "boom");
      expect(error).toHaveBeenCalledTimes(2);
      expect(takeActWarnings()).toEqual([
        "An update to Home inside a test was not wrapped in act(...).",
      ]);
      expect(takeActWarnings()).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  // A test that replaces console.error itself can swallow React's act warnings, and the act guard in
  // tests/setup-ui.ts never hears them, for example after an early mockRestore(). quietConsoleErrors()
  // in tests/act-guard.ts silences the console while still handing act warnings to the guard.
  it("mocks console.error only through quietConsoleErrors()", () => {
    const directory = new URL(".", import.meta.url);
    const own = /spyOn\(\s*console\s*,\s*["'`]error["'`]|console\.error\s*=(?!=)/;
    const offenders = readdirSync(directory, { recursive: true, encoding: "utf8" })
      .filter(
        (file) =>
          /\.[cm]?[jt]sx?$/.test(file) &&
          !["act-guard.ts", "setup-ui.ts", "test-harness-guards.test.ts"].includes(file),
      )
      .filter((file) => own.test(readFileSync(new URL(file, directory), "utf8")));
    expect(offenders, "use quietConsoleErrors() from tests/act-guard.ts").toEqual([]);
  });
});

describe("Node engine check", () => {
  const range = "^24.22.2 || ^26.13.0";
  it("accepts versions at or above each alternative's floor within its major", () => {
    for (const version of ["v24.22.2", "24.22.3", "v24.23.0", "v26.13.0", "v26.20.1"])
      expect([version, satisfiesEngine(version, range)]).toEqual([version, true]);
  });
  it("refuses older releases in the same major and other majors", () => {
    for (const version of ["v24.18.0", "v24.22.1", "v26.12.9", "v25.0.0", "v22.30.0", "v28.0.0"])
      expect([version, satisfiesEngine(version, range)]).toEqual([version, false]);
  });
  it("refuses a range form it cannot check instead of passing everything", () => {
    expect(() => satisfiesEngine("v24.22.2", ">=24")).toThrow(/only understands/);
  });
  it("understands the range package.json declares", () => {
    const declared = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
      .engines.node;
    expect(() => satisfiesEngine(process.version, declared)).not.toThrow();
  });
});

describe("browser suite ports", () => {
  // ports.ts reads the environment when it loads, as Playwright's config and the e2e server do.
  async function load(value: string | undefined) {
    if (value === undefined) delete process.env.E2E_PORT;
    else process.env.E2E_PORT = value;
    vi.resetModules();
    return import("../e2e/ports");
  }

  const saved = process.env.E2E_PORT;
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    if (saved === undefined) delete process.env.E2E_PORT;
    else process.env.E2E_PORT = saved;
  });

  it("uses 4173 and the next port when the suite runs without check-all", async () => {
    const { port, controlPort } = await load(undefined);
    expect([port, controlPort]).toEqual([4173, 4174]);
  });

  it("treats an empty E2E_PORT as unset", async () => {
    expect((await load("")).port).toBe(4173);
  });

  it("moves both ports to the one check-all chose", async () => {
    const { port, controlPort } = await load("43120");
    expect([port, controlPort]).toEqual([43120, 43121]);
  });

  it.each([
    ["a word", "abc"],
    ["a privileged port", "80"],
    ["a port whose control port would not exist", "65535"],
  ])("refuses %s, so a typo never lands on another worktree's port 4173", async (_name, value) => {
    await expect(load(value)).rejects.toThrow(/E2E_PORT must be a whole number from 1024 to 65534/);
  });

  it("accepts the highest port that leaves room for the control port", async () => {
    expect((await load("65534")).controlPort).toBe(65535);
  });
});
