import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { satisfiesEngine } from "../../scripts/node-engine.ts";
import { quietConsoleErrors, takeActWarnings } from "../act-guard";
import { setupFastTmp } from "../helpers/fast-tmp";
import { waitForUi } from "../ui-harness";

it("groups new suites by domain, leaving the cross-platform contract entry at the root", () => {
  const topLevel = readdirSync(new URL("../", import.meta.url)).filter((name) =>
    name.endsWith(".test.ts"),
  );
  expect(topLevel).toEqual(["native-contract.test.ts"]);
});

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
    const directory = new URL("../", import.meta.url);
    const own = /spyOn\(\s*console\s*,\s*["'`]error["'`]|console\.error\s*=(?!=)/;
    const offenders = readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          /\.[cm]?[jt]sx?$/.test(file) &&
          !["act-guard.ts", "setup-ui.ts", "tooling/test-harness-guards.test.ts"].includes(file),
      )
      .filter((file) => own.test(readFileSync(new URL(file, directory), "utf8")));
    expect(offenders, "use quietConsoleErrors() from tests/act-guard.ts").toEqual([]);
  });

  it("leaves fake-timer restoration in jsdom tests to setup-ui", () => {
    const directory = new URL("../", import.meta.url);
    // Split so Vitest's own environment scanner does not switch this node test file to jsdom.
    const jsdomHeader = "// @" + "vitest-environment jsdom";
    const offenders = readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
      .filter((file) => {
        const text = readFileSync(new URL(file, directory), "utf8");
        return text.startsWith(jsdomHeader) && /\bvi\.useRealTimers\s*\(/.test(text);
      });
    expect(offenders, "tests/setup-ui.ts restores timers after it flushes the last frame").toEqual(
      [],
    );
  });
  it("restores or snapshots every Object.defineProperty mutation on browser globals and prototypes", () => {
    const directory = new URL("../", import.meta.url);
    const setupSource = readFileSync(new URL("setup-ui.ts", directory), "utf8");
    const targetsHeader = "const targets: DescriptorTarget[] = [";
    const targetsStart = setupSource.indexOf(targetsHeader);
    const targetsEnd = setupSource.indexOf("];", targetsStart);
    expect(targetsStart).toBeGreaterThan(-1);
    expect(targetsEnd).toBeGreaterThan(targetsStart);
    const covered = new Set<string>();
    for (const match of setupSource
      .slice(targetsStart + targetsHeader.length, targetsEnd)
      .matchAll(/\[\s*([A-Za-z0-9_.]+)\s*,\s*["']([^"']+)["']\s*\]/g)) {
      covered.add(`${match[1]}.${match[2]}`);
    }

    const extractBlock = (text: string, openBraceIndex: number): string => {
      let depth = 0;
      for (let i = openBraceIndex; i < text.length; i++) {
        if (text[i] === "{") depth++;
        else if (text[i] === "}") {
          depth--;
          if (depth === 0) return text.slice(openBraceIndex, i + 1);
        }
      }
      return "";
    };
    const cleanupBlocks = (source: string): string[] => {
      const blocks: string[] = [];
      for (const match of source.matchAll(/\b(?:finally|afterEach|afterAll)\b/g)) {
        const rest = source.slice(match.index + match[0].length);
        const open = rest.indexOf("{");
        if (open < 0 || open > 40) continue;
        blocks.push(extractBlock(rest, open));
      }
      return blocks;
    };
    const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const isTarget = (expr: string) =>
      /^(?:window|navigator|document|document\.documentElement|globalThis|URL|[A-Z]\w*\.prototype)$/.test(
        expr,
      );
    const stripComments = (source: string) =>
      source.replace(
        /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
        (match, literal: string | undefined) => (literal ? match : " "),
      );

    const offenders: string[] = [];
    const files = readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(
      (file) =>
        /\.[cm]?[jt]sx?$/.test(file) &&
        ![
          "setup-ui.ts",
          "tooling/test-harness-guards.test.ts",
          "helpers/page-lifecycle.ts",
        ].includes(file.replaceAll("\\", "/")),
    );
    for (const file of files) {
      const code = stripComments(readFileSync(new URL(file, directory), "utf8"));
      const cleanups = cleanupBlocks(code);
      const hasPageLifetime =
        /\btrackPageLifetime\s*\(/.test(code) && /\b(?:afterAll|afterEach)\s*\(/.test(code);
      for (const match of code.matchAll(/Object\.defineProperty\(\s*([^,]+?)\s*,\s*([^,)]+)/g)) {
        const target = match[1]!.trim();
        const keyExpr = match[2]!.trim();
        if (!isTarget(target)) continue;
        let keys: string[];
        const literal = keyExpr.match(/^["']([^"']+)["']$/);
        if (literal) {
          keys = [literal[1]!];
        } else {
          const before = code.slice(Math.max(0, match.index - 400), match.index);
          const loopMatch = new RegExp(
            `for\\s*\\(\\s*const\\s*\\[\\s*${escapeRegExp(keyExpr)}\\b[^\\]]*\\]\\s*of\\s*(\\[[\\s\\S]*?\\])\\s*(?:as\\s+const)?\\s*\\)\\s*\\{?\\s*$`,
          ).exec(before);
          keys = loopMatch
            ? [...loopMatch[1]!.matchAll(/\[\s*["']([^"']+)["']/g)].map((entry) => entry[1]!)
            : [keyExpr];
        }
        for (const key of keys) {
          const id = `${target}.${key}`;
          if (covered.has(id)) continue;
          if (
            hasPageLifetime &&
            (id === "globalThis.WebSocket" || id === "window.addEventListener")
          )
            continue;
          const t = escapeRegExp(target);
          const k = escapeRegExp(key);
          const restore = new RegExp(
            `Object\\.defineProperty\\(\\s*${t}\\s*,\\s*["']${k}["']|Reflect\\.deleteProperty\\(\\s*${t}\\s*,\\s*["']${k}["']|\\bdelete\\s+${t}\\.${k}\\b`,
          );
          if (!cleanups.some((block) => restore.test(block))) {
            offenders.push(`${file}: ${id}`);
          }
        }
      }
    }
    expect(
      offenders,
      "add the target to tests/setup-ui.ts targets or restore it in finally/afterEach/afterAll/trackPageLifetime",
    ).toEqual([]);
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
    const declared = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ).engines.node;
    expect(() => satisfiesEngine(process.version, declared)).not.toThrow();
  });
});

describe("browser suite ports", () => {
  // ports.ts reads E2E_PORT when it loads for standalone e2e/server.ts runs; Playwright workers use ephemeral ports.
  async function load(value: string | undefined) {
    if (value === undefined) delete process.env.E2E_PORT;
    else process.env.E2E_PORT = value;
    vi.resetModules();
    return import("../../e2e/ports");
  }

  const saved = process.env.E2E_PORT;
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    if (saved === undefined) delete process.env.E2E_PORT;
    else process.env.E2E_PORT = saved;
  });

  it("uses 4173 and the next port when standalone e2e/server.ts runs without E2E_PORT", async () => {
    const { port, controlPort } = await load(undefined);
    expect([port, controlPort]).toEqual([4173, 4174]);
  });

  it("treats an empty E2E_PORT as unset", async () => {
    expect((await load("")).port).toBe(4173);
  });

  it("moves both ports to the requested E2E_PORT", async () => {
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

describe("fast temp directory helper", () => {
  const created: string[] = [];
  afterEach(() => {
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fakeShm() {
    const dir = mkdtempSync(join(tmpdir(), "wildbots-fake-shm-"));
    created.push(dir);
    return dir;
  }

  it("creates a 0755 directory on Linux when TMPDIR is unset and removes it on teardown", () => {
    const shmDir = fakeShm();
    const env: NodeJS.ProcessEnv = {};
    const teardown = setupFastTmp({
      platform: "linux",
      env,
      shmDir,
      freeBytes: () => 4 * 1024 * 1024 * 1024,
      probeExec: () => true,
      pid: 4242,
      isPidAlive: () => true,
      registerExit: false,
    });
    expect(teardown).toBeTypeOf("function");
    expect(env.TMPDIR).toMatch(
      new RegExp(`^${shmDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/wildbots-tests-4242-`),
    );
    const createdDir = env.TMPDIR!;
    expect(statSync(createdDir).mode & 0o777).toBe(0o755);
    teardown!();
    expect(env.TMPDIR).toBeUndefined();
    expect(existsSync(createdDir)).toBe(false);
  });

  it("respects a caller TMPDIR and leaves non-Linux platforms unchanged", () => {
    const shmDir = fakeShm();
    const withCaller: NodeJS.ProcessEnv = { TMPDIR: "/custom/tmp" };
    expect(
      setupFastTmp({
        platform: "linux",
        env: withCaller,
        shmDir,
        freeBytes: () => 4 * 1024 * 1024 * 1024,
        probeExec: () => true,
        registerExit: false,
      }),
    ).toBeUndefined();
    expect(withCaller.TMPDIR).toBe("/custom/tmp");

    const macEnv: NodeJS.ProcessEnv = {};
    expect(
      setupFastTmp({
        platform: "darwin",
        env: macEnv,
        shmDir,
        freeBytes: () => 4 * 1024 * 1024 * 1024,
        probeExec: () => true,
        registerExit: false,
      }),
    ).toBeUndefined();
    expect(macEnv.TMPDIR).toBeUndefined();
  });

  it("falls back when space is below 2 GB or scripts cannot execute in the mount", () => {
    const shmDir = fakeShm();
    const lowSpace: NodeJS.ProcessEnv = {};
    expect(
      setupFastTmp({
        platform: "linux",
        env: lowSpace,
        shmDir,
        freeBytes: () => 1024 * 1024 * 1024,
        probeExec: () => true,
        registerExit: false,
      }),
    ).toBeUndefined();
    expect(lowSpace.TMPDIR).toBeUndefined();

    const noExec: NodeJS.ProcessEnv = {};
    expect(
      setupFastTmp({
        platform: "linux",
        env: noExec,
        shmDir,
        freeBytes: () => 4 * 1024 * 1024 * 1024,
        probeExec: () => false,
        registerExit: false,
      }),
    ).toBeUndefined();
    expect(noExec.TMPDIR).toBeUndefined();
    expect(readdirSync(shmDir)).toEqual([]);
  });

  it("cleans up folders from dead runs while keeping live runs and unrelated folders", () => {
    const shmDir = fakeShm();
    const dead = join(shmDir, "wildbots-tests-1111-aaa");
    const live = join(shmDir, "wildbots-tests-2222-bbb");
    const other = join(shmDir, "unrelated-folder");
    mkdirSync(dead);
    mkdirSync(live);
    mkdirSync(other);
    const env: NodeJS.ProcessEnv = {};
    const teardown = setupFastTmp({
      platform: "linux",
      env,
      shmDir,
      freeBytes: () => 4 * 1024 * 1024 * 1024,
      probeExec: () => true,
      pid: 3333,
      isPidAlive: (pid) => pid === 2222,
      registerExit: false,
    });
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(other)).toBe(true);
    teardown!();
  });
});

describe("vi.waitFor defaults", () => {
  it("polls frequently by default while still honoring caller timeout overrides", async () => {
    let attempts = 0;
    await vi.waitFor(() => {
      attempts += 1;
      if (attempts < 3) throw new Error("not yet");
    });
    expect(attempts).toBe(3);

    await expect(
      vi.waitFor(() => {
        throw new Error("numeric timeout");
      }, 20),
    ).rejects.toThrow("numeric timeout");

    await expect(
      vi.waitFor(
        () => {
          throw new Error("object timeout");
        },
        { timeout: 20, interval: 5 },
      ),
    ).rejects.toThrow("object timeout");
  });
});

describe("waitForUi", () => {
  it("waits past 2,500 real ms under fake timers while capping fake clock advance at 1,000 ms", async () => {
    const realTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    let ready = false;
    const timer = realTimeout(() => {
      ready = true;
    }, 2_500);
    try {
      const startFake = Date.now();
      await waitForUi(() => {
        expect(ready).toBe(true);
      });
      expect(Date.now() - startFake).toBeLessThanOrEqual(1_000);
    } finally {
      realClearTimeout(timer);
      vi.useRealTimers();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined }).IS_REACT_ACT_ENVIRONMENT =
        prevAct;
    }
  });
});
