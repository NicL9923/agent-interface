/** Tests for .agents/tools/chrome-sandbox-profile.mjs using a temporary root and stubbed commands. */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM tool script without .d.ts
import * as tool from "../.agents/tools/chrome-sandbox-profile.mjs";
import { blockedOutput } from "../src/server/harness/chrome-sandbox.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const chrome = "/home/wildbots/.cache/ms-playwright/chromium-1/chrome-linux64/chrome";
type Run = { returncode: number; stdout: string; stderr: string };
const ok: Run = { returncode: 0, stdout: "", stderr: "" };
const answer = (result: object): Run => ({ ...ok, stdout: `${JSON.stringify(result)}\n` });

function host({ replaceable = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wb-apparmor-"));
  roots.push(root);
  const base = new tool.System(root);
  const calls: string[][] = [];
  const state = { launch: answer({ state: "works" }), parser: ok as Run };
  const place = (path: string, content: string | Buffer, mode = 0o755) => {
    mkdirSync(dirname(base.path(path)), { recursive: true });
    writeFileSync(base.path(path), content);
    chmodSync(base.path(path), mode);
  };
  const loaded = (names: string) => place(tool.LOADED, names, 0o644);
  place(chrome, Buffer.from("\u007fELF rest of the browser"));
  const system = Object.assign(base, {
    requireRoot() {},
    replaceable: () => replaceable,
    run(argv: string[]) {
      calls.push(argv);
      if (argv[0] === "runuser") return state.launch;
      if (argv.includes("--replace")) loaded(`${tool.PROFILE} (unconfined)\n`);
      if (argv.includes("--remove")) loaded("");
      return state.parser;
    },
  });
  return { system, calls, state, place, loaded };
}

describe("chrome-sandbox-profile.mjs", () => {
  it("grants user namespaces to exactly the configured binary, and loads the profile", () => {
    const { system, calls } = host();
    expect(tool.install(system, chrome)).toEqual({
      installed: true,
      binary: chrome,
      changed: true,
      warnings: [],
    });
    const text = system.read(tool.PROFILE_FILE);
    expect(text).toContain(`profile wildbots-chrome "${chrome}" flags=(unconfined) {\n  userns,`);
    expect(tool.installedBinary(text)).toBe(chrome);
    expect(calls.map((argv) => argv.slice(0, 2))).toEqual([
      ["apparmor_parser", "--skip-kernel-load"],
      ["apparmor_parser", "--replace"],
    ]);
    // A second run changes nothing but still makes sure it is loaded.
    expect(tool.install(system, chrome)).toMatchObject({ changed: false });
    expect(tool.check(system)).toMatchObject({ ok: true, problems: [] });
  });

  it("follows a symlink to the browser it names", () => {
    const { system } = host();
    mkdirSync(system.path("/opt"), { recursive: true });
    symlinkSync(system.path(chrome), system.path("/opt/browser"));
    expect(tool.install(system, "/opt/browser")).toMatchObject({ binary: chrome });
  });

  it.each([
    ["a launcher script", "/usr/bin/google-chrome", "#!/bin/sh\n", 0o755, "launcher script"],
    ["a file that is not executable", "/opt/chrome", "\u007fELF", 0o644, "not a program"],
    ["a pattern", "/opt/chrome*/chrome", "\u007fELF", 0o755, "would not match exactly"],
    ["a variable", "/opt/@{HOME}/chrome", "\u007fELF", 0o755, "would not match exactly"],
    ["a quote", '/opt/a"b/chrome', "\u007fELF", 0o755, "would not match exactly"],
  ])("refuses %s", (_label, path, content, mode, reason) => {
    const { system, place, calls } = host();
    place(path, content, mode);
    expect(() => tool.install(system, path)).toThrow(reason);
    expect(system.read(tool.PROFILE_FILE)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("refuses a missing browser", () => {
    expect(() => tool.install(host().system, "/opt/none")).toThrow("No browser at /opt/none.");
  });

  it("leaves a profile it did not write, and a binary another profile covers, alone", () => {
    const foreign = host();
    foreign.place(tool.PROFILE_FILE, "profile mine /x {}\n", 0o644);
    expect(() => tool.install(foreign.system, chrome)).toThrow("was not written by this tool");
    expect(() => tool.remove(foreign.system)).toThrow("was not written by this tool");
    expect(foreign.system.read(tool.PROFILE_FILE)).toBe("profile mine /x {}\n");

    const covered = host();
    covered.place(
      "/etc/apparmor.d/chrome",
      `abi <abi/4.0>,\nprofile chrome ${chrome} flags=(unconfined) {\n}\n`,
      0o644,
    );
    expect(() => tool.install(covered.system, chrome)).toThrow("already covers");
  });

  it("writes nothing when the profile does not parse", () => {
    const { system, state } = host();
    state.parser = { returncode: 1, stdout: "", stderr: "syntax error" };
    expect(() => tool.install(system, chrome)).toThrow("Checking the profile failed");
    expect(system.read(tool.PROFILE_FILE)).toBeNull();
  });

  it("warns when an account other than root can replace the browser", () => {
    const { system } = host({ replaceable: true });
    expect(tool.install(system, chrome).warnings).toEqual([
      expect.stringContaining("can be replaced by an account other than root"),
    ]);
  });

  it("reports an unloaded profile, an edited file and a browser that moved", () => {
    const { system, place, loaded } = host();
    tool.install(system, chrome);
    const next = chrome.replace("chromium-1", "chromium-2");
    place(next, "\u007fELF");
    loaded("another (enforce)\n");
    system.write(tool.PROFILE_FILE, `${system.read(tool.PROFILE_FILE)}# edited\n`);
    const result = tool.check(system, { path: next });
    expect(result.ok).toBe(false);
    expect(result.checks).toEqual({ fileCurrent: false, loaded: false, coversBinary: false });
    expect(result.problems.join("\n")).toContain(`covers ${chrome}, not ${next}`);
    unlinkSync(system.path(chrome));
    expect(tool.check(system).problems.join("\n")).toContain(`No browser at ${chrome}.`);
  });

  it("proves a sandboxed launch as the service user, away from root's session", () => {
    const { system, state, calls } = host();
    tool.install(system, chrome);
    expect(tool.check(system, { user: "wildbots" })).toMatchObject({
      ok: true,
      checks: { sandboxedLaunch: true },
    });
    expect(calls.at(-1)?.join(" ")).toMatch(
      /^runuser --user wildbots -- setsid --wait env -i PATH=\/usr\/bin:\/bin /,
    );
    expect(calls.at(-1)?.at(-2)).toBe(chrome);
    state.launch = answer({ state: "blocked", detail: "FATAL: No usable sandbox!" });
    const blocked = tool.check(system, { user: "wildbots" });
    expect(blocked.ok).toBe(false);
    expect(blocked.problems).toEqual(["FATAL: No usable sandbox!"]);
    state.launch = { returncode: 1, stdout: "", stderr: "runuser: user x does not exist\n" };
    expect(tool.check(system, { user: "x" }).problems).toEqual([
      "Exited 1: runuser: user x does not exist",
    ]);
  });

  it("runs its own check in the process it starts", () => {
    const { system, place } = host();
    place("/a browser", "#!/bin/sh\nprintf x >&4\nexec sleep 30\n");
    // The real command, as this user rather than through runuser.
    const { run } = tool.System.prototype;
    system.run = (argv: string[], options?: object) => run.call(system, argv.slice(4), options);
    expect(tool.launches(system, system.path("/a browser"), "u")).toEqual({
      ok: true,
      detail: "Started with the sandbox on.",
    });
  });

  it("stops the browser and deletes its files when the check is cut short", async () => {
    const { system, place } = host();
    const seen = system.path("/seen");
    place(
      "/browser",
      `#!/bin/sh\nfor a; do case $a in --user-data-dir=*) echo "$$ \${a#*=}" > ${seen}; esac; done\nexec sleep 30\n`,
    );
    const { run } = tool.System.prototype;
    system.run = (argv: string[], options?: object) =>
      run.call(system, argv.slice(4), { ...options, timeout: 4_000 });
    expect(tool.launches(system, system.path("/browser"), "u")).toMatchObject({ ok: false });
    const [pid, profile] = readFileSync(seen, "utf8").trim().split(" ");
    await expect.poll(() => existsSync(profile)).toBe(false);
    await expect
      .poll(() => {
        try {
          process.kill(Number(pid), 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  });

  it("says when a command ran out of time, and what it said before that", () => {
    const done = new tool.System().run(["sh", "-c", "echo hm >&2; exec sleep 30"], {
      timeout: 2_000,
    });
    expect(done.returncode).toBe(1);
    expect(done.stderr).toMatch(/hm[^]*ETIMEDOUT/);
  });

  it("recognizes every way Chrome says it has no sandbox", () => {
    for (const line of [
      "No usable sandbox!",
      "The SUID sandbox helper binary was found, but is not configured correctly.",
      "Failed to move to new namespace: Operation not permitted",
      "[1:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:1] x",
      "[1:FATAL:sandbox/linux/services/credentials.cc:1] x",
    ])
      expect([line, tool.BLOCKED.test(line)]).toEqual([line, true]);
    expect(tool.BLOCKED.test("[1:FATAL:ui/gfx/font.cc:1] x")).toBe(false);
    expect(tool.BLOCKED.source).toBe(blockedOutput.source);
  });

  it("unloads and deletes only its own profile, and can be run twice", () => {
    const { system, calls } = host();
    tool.install(system, chrome);
    expect(tool.remove(system)).toEqual({ removed: true });
    expect(calls.at(-1)?.slice(0, 2)).toEqual(["apparmor_parser", "--remove"]);
    expect(system.read(tool.PROFILE_FILE)).toBeNull();
    expect(tool.remove(system)).toEqual({ removed: false });
  });

  it("rejects a command line it does not understand", () => {
    const { system } = host();
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const argv of [[], ["install"], ["check", "--user"], ["install", "--path", "x"]])
      expect(() => tool.main(argv, system)).toThrow("Usage:");
    expect(tool.main(["install", "--binary", chrome], system)).toBe(0);
    expect(tool.main(["check"], system)).toBe(0);
    expect(tool.main(["remove"], system)).toBe(0);
  });
});
