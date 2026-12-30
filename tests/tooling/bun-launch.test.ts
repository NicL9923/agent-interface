/** scripts/bun-launch.sh picks the Bun the active release pins, so a rollback also rolls back Bun. */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { pinnedBun } from "../helpers/pinned-bun";

const LAUNCHER = fileURLToPath(new URL("../../scripts/bun-launch.sh", import.meta.url));
let appBase: string;

/** A release under APP_BASE/releases that pins `version`, with a fake service check and Bun binary. */
function release(name: string, version: string) {
  const dir = join(appBase, "releases", name);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(LAUNCHER, join(dir, "scripts", "bun-launch.sh"));
  writeFileSync(join(dir, ".bun-version"), `${version}\n`);
  writeFileSync(
    join(dir, "scripts", "bun-service-check.mjs"),
    "console.log(`checked ${process.argv.slice(2).join(' ')} in ${process.cwd()}`);\n",
  );
  const bunDir = join(appBase, "runtime", `bun-v${version}`);
  mkdirSync(bunDir, { recursive: true });
  writeFileSync(join(bunDir, "bun"), `#!/bin/sh\necho "bun ${version} $* in $(pwd -P)"\n`);
  chmodSync(join(bunDir, "bun"), 0o755);
  return dir;
}
/** Runs the launcher the way systemd does: from APP_BASE/current. */
function launch(mode: string, args: string[] = [], cwd = join(appBase, "current")) {
  const script =
    cwd === join(appBase, "current")
      ? "scripts/bun-launch.sh"
      : join(appBase, "current", "scripts", "bun-launch.sh");
  return spawnSync("/bin/sh", [script, mode, ...args], { cwd, encoding: "utf8" });
}
function point(target: string) {
  rmSync(join(appBase, "current"), { force: true });
  symlinkSync(target, join(appBase, "current"));
}

beforeEach(() => {
  appBase = realpathSync(mkdtempSync(join(tmpdir(), "wildbots-bun-launch-")));
});
afterEach(() => rmSync(appBase, { recursive: true, force: true }));

it("runs and checks the Bun pinned by whichever release is current, before and after a rollback", () => {
  const old = release("release-old", "1.4.5");
  const next = release("release-next", "1.5.0");
  point(next);
  expect(launch("check").stdout.trim()).toBe(
    `checked ${appBase}/runtime/bun-v1.5.0/bun in ${next}`,
  );
  expect(launch("run").stdout.trim()).toBe(
    `bun 1.5.0 run --no-env-file --no-install dist/server/index.js in ${next}`,
  );
  // A rollback only moves `current`; the old release brings its own Bun back with it.
  point(old);
  expect(launch("check").stdout.trim()).toBe(`checked ${appBase}/runtime/bun-v1.4.5/bun in ${old}`);
  expect(launch("run").stdout.trim()).toBe(
    `bun 1.4.5 run --no-env-file --no-install dist/server/index.js in ${old}`,
  );
});

it("launches the terminal supervisor with the pinned Bun from /", () => {
  const old = release("release-old", "1.4.5");
  const next = release("release-next", "1.5.0");
  const workspace = join(appBase, "shared", "computer", "workspace");
  mkdirSync(workspace, { recursive: true });
  const args = [
    "--serve",
    "--socket",
    join(appBase, "shared", "computer", "terminal", "tmux.sock"),
    "--cwd",
    workspace,
  ];
  point(next);
  expect(launch("check-terminal", [], workspace).stdout.trim()).toBe(
    `checked --server-only ${appBase}/runtime/bun-v1.5.0/bun in ${next}`,
  );
  expect(launch("check", [], workspace).stdout.trim()).toBe(
    `checked ${appBase}/runtime/bun-v1.5.0/bun in ${next}`,
  );
  expect(launch("terminal", args, workspace).stdout.trim()).toBe(
    `bun 1.5.0 run --no-env-file --no-install ${next}/dist/server/terminal-host.js ${args.join(" ")} in /`,
  );
  point(old);
  expect(launch("terminal", args, workspace).stdout.trim()).toBe(
    `bun 1.4.5 run --no-env-file --no-install ${old}/dist/server/terminal-host.js ${args.join(" ")} in /`,
  );
});

it("ignores a bunfig.toml in the caller's cwd when launching the terminal supervisor", async ({
  skip,
}) => {
  const bun = await pinnedBun(skip);
  const probe = spawnSync(bun, ["--no-env-file", "-p", "process.execPath"], { encoding: "utf8" });
  expect(probe.status, probe.stderr).toBe(0);
  const realBun = probe.stdout.trim();
  const dir = release("release-real", "1.4.5");
  const bunLink = join(appBase, "runtime", "bun-v1.4.5", "bun");
  rmSync(bunLink, { force: true });
  symlinkSync(realBun, bunLink);
  mkdirSync(join(dir, "dist", "server"), { recursive: true });
  writeFileSync(
    join(dir, "dist", "server", "terminal-host.js"),
    "console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));\n",
  );
  const workspace = join(appBase, "shared", "computer", "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "bunfig.toml"), 'preload = ["./missing.ts"]\n');
  point(dir);
  const result = launch(
    "terminal",
    ["--serve", "--socket", "/tmp/t.sock", "--cwd", workspace],
    workspace,
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    cwd: "/",
    args: ["--serve", "--socket", "/tmp/t.sock", "--cwd", workspace],
  });
});

it("refuses an unknown mode", () => {
  point(release("release-one", "1.4.5"));
  const result = launch("start");
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "Usage: bun-launch.sh check|check-terminal|run|terminal [args...]",
  );
});

it("fails when the release's pinned Bun is not installed", () => {
  const dir = release("release-one", "1.4.5");
  writeFileSync(join(dir, ".bun-version"), "9.9.9\n");
  point(dir);
  expect(launch("run").status).not.toBe(0);
});

it("documents check-terminal for the terminal systemd unit in docs/Hosting.md", () => {
  const hosting = readFileSync(new URL("../../docs/Hosting.md", import.meta.url), "utf8");
  const iniBlocks = [...hosting.matchAll(/```ini\r?\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
  const terminalBlock = iniBlocks.find((block) => /bun-launch\.sh\s+terminal\b/.test(block)) ?? "";
  expect(terminalBlock).toBeDefined();
  expect(terminalBlock).toMatch(
    /^ExecStartPre=\/bin\/sh\s+APP_BASE\/current\/scripts\/bun-launch\.sh\s+check-terminal$/m,
  );
});
