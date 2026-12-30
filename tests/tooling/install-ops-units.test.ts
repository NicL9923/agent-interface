/** The idempotent timer installer: .agents/tools/install-ops-units.mjs. */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const tool = resolve(".agents/tools/install-ops-units.mjs");
let tmp: string;
let units: string;
let appBase: string;
let log: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wildbots-units-"));
  units = join(tmp, ".config/systemd/user");
  appBase = join(tmp, "app");
  log = join(tmp, "systemctl.log");
  mkdirSync(join(appBase, "shared"), { recursive: true });
  mkdirSync(join(tmp, "bin"));
  writeFileSync(join(tmp, "bin/systemctl"), `#!/bin/sh\necho "$*" >> '${log}'\n`);
  chmodSync(join(tmp, "bin/systemctl"), 0o755);
  settings();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const settings = (extra = "") =>
  writeFileSync(
    join(appBase, "shared/app.env"),
    `APP_DATABASE=${appBase}/shared/app.sqlite\nAPP_BACKUP_DIR=${appBase}/backups\n${extra}`,
  );
const install = (...args: string[]) =>
  spawnSync(process.execPath, [tool, "--app-base", appBase, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, PATH: `${join(tmp, "bin")}${delimiter}${process.env.PATH}` },
  });
const unit = (name: string) => readFileSync(join(units, name), "utf8");

describe("ops unit installer", () => {
  it("shows the difference and changes nothing until asked", () => {
    const result = install();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("+ExecStart=");
    expect(result.stdout).toContain("Nothing was changed");
    expect(existsSync(units)).toBe(false);
    expect(existsSync(log)).toBe(false);
  });

  it("handles a removed off-host destination explicitly without touching independent timers", () => {
    writeFileSync(
      join(tmp, "bin/systemctl"),
      `#!/bin/sh
echo "$*" >> '${log}'
if [ "$2" = "is-enabled" ]; then
  echo "\${FAKE_TIMER_STATE:-enabled}"
  [ "\${FAKE_TIMER_STATE:-enabled}" = "enabled" ] && exit 0 || exit 1
fi
`,
    );
    chmodSync(join(tmp, "bin/systemctl"), 0o755);

    settings("OFFHOST_BACKUP_DESTINATION=home-nas:backups\n");
    expect(install("--apply").status).toBe(0);
    settings("");

    // Preview warns and changes nothing.
    const preview = install();
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain("agent-interface-offhost.timer is still enabled");
    expect(preview.stdout).toContain("--disable-offhost");

    // Apply without --disable-offhost leaves the timer alone.
    const keep = install("--apply");
    expect(keep.status, keep.stderr).toBe(0);
    expect(keep.stdout).toContain("Left agent-interface-offhost.timer unchanged");
    expect(readFileSync(log, "utf8")).not.toContain("disable --now");

    // Apply with --disable-offhost stops and disables the installer-managed timer.
    const disable = install("--apply", "--disable-offhost");
    expect(disable.status, disable.stderr).toBe(0);
    expect(readFileSync(log, "utf8")).toContain("disable --now agent-interface-offhost.timer");

    // Already disabled reports cleanly without disabling again.
    writeFileSync(log, "");
    const already = spawnSync(
      process.execPath,
      [tool, "--app-base", appBase, "--apply", "--disable-offhost"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: tmp,
          FAKE_TIMER_STATE: "disabled",
          PATH: `${join(tmp, "bin")}${delimiter}${process.env.PATH}`,
        },
      },
    );
    expect(already.status, already.stderr).toBe(0);
    expect(already.stdout).toContain("already disabled");
    expect(readFileSync(log, "utf8")).not.toContain("disable --now");

    writeFileSync(
      join(tmp, "bin/systemctl"),
      '#!/bin/sh\nif [ "$2" = "is-enabled" ]; then exit 1; fi\n',
    );
    const unknown = install();
    expect(unknown.stdout).toContain("could not determine");
    expect(unknown.stdout).toContain("--disable-offhost");
    // Independently managed off-host service is never disabled.
    writeFileSync(
      join(units, "agent-interface-offhost.service"),
      "[Service]\nExecStart=/opt/other/offhost.sh\n",
    );
    writeFileSync(log, "");
    const external = install("--apply", "--disable-offhost");
    expect(external.status, external.stderr).toBe(0);
    expect(external.stdout).toContain("not managed by");
    expect(readFileSync(log, "utf8")).not.toContain("disable --now");
  });

  it("keeps the Node and command line an installed backup unit uses, and is idempotent", () => {
    const node = join(tmp, "runtime/node");
    mkdirSync(join(tmp, "runtime"));
    writeFileSync(node, "");
    mkdirSync(units, { recursive: true });
    const before = `[Service]\nExecStart=${node} /old/backup-app.mjs a b\n`;
    writeFileSync(join(units, "agent-interface-backup.service"), before);

    expect(install("--apply").status).toBe(0);
    const service = unit("agent-interface-backup.service");
    expect(service).toContain(
      `ExecStart=${node} ${appBase}/current/.agents/tools/backup-app.mjs \${APP_DATABASE} \${APP_BACKUP_DIR}\n`,
    );
    expect(service).toContain("PrivateTmp=yes\nNoNewPrivileges=yes\n");
    expect(unit("agent-interface-backup.service.previous")).toBe(before);
    expect(unit("agent-interface-watch.service")).toContain(`--env ${appBase}/shared/alerts.env`);
    for (const name of readdirSync(units).filter((name) => !name.endsWith(".previous")))
      expect(unit(name)).not.toContain("@");

    const again = install("--apply");
    expect(again.stdout).toContain("Unit files are up to date");
    expect(again.stdout).not.toContain("+ExecStart");
    expect(unit("agent-interface-backup.service.previous")).toBe(before);
  });

  it("enables the off-host timer only once a destination is set", () => {
    install("--apply");
    expect(readFileSync(log, "utf8")).not.toContain("offhost");
    settings("OFFHOST_BACKUP_DESTINATION=home-nas:backups\n");
    install("--apply");
    expect(readFileSync(log, "utf8")).toContain(
      "--user enable agent-interface-backup.timer agent-interface-watch.timer agent-interface-offhost.timer",
    );
  });

  it("refuses a path systemd would read differently, and an unconfigured host", () => {
    expect(install("--node", "/opt/my node/node").stderr).toContain("--node must be");
    writeFileSync(join(appBase, "shared/app.env"), "APP_DATABASE=/x\n");
    expect(install("--apply").stderr).toContain("Set APP_BACKUP_DIR");
    expect(existsSync(log)).toBe(false);
  });
});
