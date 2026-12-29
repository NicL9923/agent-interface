#!/usr/bin/env node
// Installs the backup and alert timers from scripts/systemd. Shows the change first.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";

const templates = fileURLToPath(new URL("../../scripts/systemd/", import.meta.url));
const { values } = parseArgs({
  options: {
    "app-base": { type: "string", default: join(homedir(), ".local/share/agent-interface") },
    node: { type: "string" },
    apply: { type: "boolean", default: false },
    "disable-offhost": { type: "boolean", default: false },
  },
});
const appBase = resolve(values["app-base"]);
const units = join(homedir(), ".config", "systemd", "user");

/** The Node an installed backup unit already names, so reinstalling never moves it. */
async function installedNode() {
  const unit = await readFile(join(units, "agent-interface-backup.service"), "utf8").catch(
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    },
  );
  const binary = /^ExecStart=(\/\S+\/node)\s/m.exec(unit)?.[1];
  return binary && existsSync(binary) ? binary : undefined;
}

const node = values.node ?? (await installedNode()) ?? process.execPath;
for (const [name, path] of [
  ["--app-base", appBase],
  ["--node", node],
])
  if (!/^\/[^\s"'\\%$]+$/.test(path))
    throw new Error(`${name} must be an absolute path without spaces, quotes, % or $.`);
const settings = parseEnv(await readFile(join(appBase, "shared/app.env"), "utf8"));
for (const key of ["APP_DATABASE", "APP_BACKUP_DIR"])
  if (!settings[key]) throw new Error(`Set ${key} in ${appBase}/shared/app.env first.`);

const changed = [];
for (const name of (await readdir(templates)).sort()) {
  const next = (await readFile(join(templates, name), "utf8"))
    .replaceAll("@APP_BASE@", appBase)
    .replaceAll("@NODE@", node);
  const target = join(units, name);
  const present = existsSync(target);
  if (present && (await readFile(target, "utf8")) === next) continue;
  changed.push({ name, target, next, present });
  const diff = spawnSync(
    "diff",
    [
      "-u",
      "--label",
      present ? target : "(not installed)",
      "--label",
      target,
      present ? target : "/dev/null",
      "-",
    ],
    { input: next, encoding: "utf8" },
  );
  if (diff.error || diff.status > 1) throw diff.error ?? new Error(diff.stderr);
  process.stdout.write(diff.stdout);
  if (existsSync(`${target}.d`))
    console.log(`Note: drop-in files in ${basename(target)}.d still apply on top of this unit.`);
}
const offhostTimer = "agent-interface-offhost.timer";
const offhostService = "agent-interface-offhost.service";
const timers = ["agent-interface-backup.timer", "agent-interface-watch.timer"];
// Its service fails without a destination, so the off-host timer waits for one.
if (settings.OFFHOST_BACKUP_DESTINATION) timers.push(offhostTimer);

async function isManagedOffhost() {
  const text = await readFile(join(units, offhostService), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text.includes(
    `${appBase}/current/.agents/tools/offhost-backup.mjs run --env ${appBase}/shared/app.env`,
  );
}

function queryTimerEnabled(timer) {
  const result = spawnSync("systemctl", ["--user", "is-enabled", timer], { encoding: "utf8" });
  if (result.error) return undefined;
  const state = (result.stdout || "").trim();
  if (["enabled", "enabled-runtime", "linked", "linked-runtime"].includes(state)) return true;
  if (["disabled", "not-found", "masked", "masked-runtime", "static", "indirect"].includes(state))
    return false;
  return undefined;
}

let offhostDiscrepancy;
let offhostManaged = false;
if (!settings.OFFHOST_BACKUP_DESTINATION && existsSync(join(units, offhostTimer))) {
  offhostManaged = await isManagedOffhost();
  if (!offhostManaged) {
    offhostDiscrepancy = "external";
    console.log(
      `Note: ${offhostTimer} exists but is not managed by ${appBase}; leaving it untouched.`,
    );
  } else {
    const enabled = queryTimerEnabled(offhostTimer);
    if (enabled === undefined)
      console.log(`Warning: could not determine whether ${offhostTimer} is enabled.`);
    if (enabled !== false) {
      offhostDiscrepancy = "enabled";
      console.log(
        `Note: OFFHOST_BACKUP_DESTINATION is unset, but installer-managed ${offhostTimer} is still ${enabled ? "enabled" : "present"}.`,
      );
    }
  }
}

if (!changed.length) console.log("Unit files are up to date.");
if (!values.apply) {
  const hint =
    offhostDiscrepancy === "enabled"
      ? ` Add --disable-offhost to stop and disable ${offhostTimer}.`
      : "";
  console.log(
    `Nothing was changed. Run again with --apply to install and enable ${timers.join(", ")}.${hint}`,
  );
} else {
  await mkdir(units, { recursive: true });
  for (const { target, next, present } of changed) {
    if (present) await copyFile(target, `${target}.previous`);
    await writeFile(target, next, { mode: 0o644 });
  }
  const systemctl = (...args) => {
    const result = spawnSync("systemctl", ["--user", ...args], { stdio: "inherit" });
    if (result.status !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed.`);
  };
  systemctl("daemon-reload");
  systemctl("enable", ...timers);
  systemctl("restart", ...timers);
  let disabledNote = "";
  if (offhostDiscrepancy === "enabled") {
    if (values["disable-offhost"]) {
      systemctl("disable", "--now", offhostTimer);
      disabledNote = ` Disabled: ${offhostTimer}.`;
    } else {
      console.log(
        `Left ${offhostTimer} unchanged. Re-run with --apply --disable-offhost to stop and disable it.`,
      );
    }
  } else if (values["disable-offhost"] && offhostManaged && !settings.OFFHOST_BACKUP_DESTINATION) {
    console.log(`${offhostTimer} is already disabled.`);
  }
  console.log(`Installed. Enabled: ${timers.join(", ")}.${disabledNote}`);
}
