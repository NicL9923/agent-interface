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

await mkdir(units, { recursive: true });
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
const timers = ["agent-interface-backup.timer", "agent-interface-watch.timer"];
// Its service fails without a destination, so the off-host timer waits for one.
if (settings.OFFHOST_BACKUP_DESTINATION) timers.push("agent-interface-offhost.timer");

if (!changed.length) console.log("Unit files are up to date.");
if (!values.apply) {
  console.log(
    `Nothing was changed. Run again with --apply to install and enable ${timers.join(", ")}.`,
  );
} else {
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
  console.log(`Installed. Enabled: ${timers.join(", ")}.`);
}
