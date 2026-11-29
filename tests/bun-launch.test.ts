/** scripts/bun-launch.sh picks the Bun the active release pins, so a rollback also rolls back Bun. */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const LAUNCHER = fileURLToPath(new URL("../scripts/bun-launch.sh", import.meta.url));
let appBase: string;

/** A release under APP_BASE/releases that pins `version`, with a fake service check and Bun binary. */
function release(name: string, version: string) {
  const dir = join(appBase, "releases", name);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(LAUNCHER, join(dir, "scripts", "bun-launch.sh"));
  writeFileSync(join(dir, ".bun-version"), `${version}\n`);
  writeFileSync(
    join(dir, "scripts", "bun-service-check.mjs"),
    "console.log(`checked ${process.argv[2]} in ${process.cwd()}`);\n",
  );
  const bunDir = join(appBase, "runtime", `bun-v${version}`);
  mkdirSync(bunDir, { recursive: true });
  writeFileSync(join(bunDir, "bun"), `#!/bin/sh\necho "bun ${version} $* in $(pwd -P)"\n`);
  chmodSync(join(bunDir, "bun"), 0o755);
  return dir;
}
/** Runs the launcher the way systemd does: from APP_BASE/current. */
function launch(mode: string) {
  const current = join(appBase, "current");
  return spawnSync("/bin/sh", ["scripts/bun-launch.sh", mode], { cwd: current, encoding: "utf8" });
}
function point(target: string) {
  rmSync(join(appBase, "current"), { force: true });
  symlinkSync(target, join(appBase, "current"));
}

beforeEach(() => {
  appBase = mkdtempSync(join(tmpdir(), "wildbots-bun-launch-"));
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

it("refuses an unknown mode", () => {
  point(release("release-one", "1.4.5"));
  const result = launch("start");
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Usage: bun-launch.sh check|run");
});

it("fails when the release's pinned Bun is not installed", () => {
  const dir = release("release-one", "1.4.5");
  writeFileSync(join(dir, ".bun-version"), "9.9.9\n");
  point(dir);
  expect(launch("run").status).not.toBe(0);
});
