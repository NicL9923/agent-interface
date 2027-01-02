#!/usr/bin/env node
/**
 * Give every assistant its own Unix account on an Ubuntu 24.04 host. Run on the host with sudo,
 * with metadata-egress-floor.mjs beside this file.
 *
 *   plan   --service NAME --app-base DIR --member EMAIL=ACCOUNT... [--shared ACCOUNT]
 *            Print every change `apply` would make. Changes nothing.
 *   apply    (same options) Accounts, home modes, file modes and ACLs, the sudo rule for each
 *            installed Bun, a copy of existing workspaces, and the metadata egress floor.
 *            Idempotent. Run it again after placing a new Bun and before deploying it, and
 *            after an interrupted run. Stop the app while it finishes a half done copy.
 *   check    (same options) Prove, as each account, what it can run and cannot read.
 *   remove   (same options) Undo apply. Turn isolation off in app.env and restart first.
 *            Accounts and their homes stay, because they hold provider sign-ins.
 *
 * It never edits shared/app.env: switching isolation on is the last, separate step. Accounts named
 * there (WILDBOTS_SHARED_OS_USER, WILDBOTS_MEMBER_OS_USERS) need no options.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { accountRefusal, assistantAccount } from "./assistant-account.ts";
import * as floor from "./metadata-egress-floor.mjs";

export const GROUP = floor.AGENTS_GROUP;
export const SUDOERS = "/etc/sudoers.d/wildbots-harness";
export const MANIFEST = "/etc/agent-interface/user-isolation.json";
export const DEFAULT_SHARED = "wildbots-shared";
export const CLIS = ["codex", "claude", "agy", "pi", "grok", "opencode"];
const ACCOUNT_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
/** The app's assistant ids. Anything else is never turned into a path. */
const ASSISTANT_ID = /^[a-z0-9_-]+$/;
/** A path goes into sudoers unquoted, so only characters that mean nothing there are allowed. */
const SUDOERS_PATH = /^\/[A-Za-z0-9_./-]+$/;

export class System extends floor.System {
  run(argv, { timeout = 60000 } = {}) {
    // A recursive ACL listing of a home folder is far larger than the default buffer.
    const done = spawnSync(argv[0], argv.slice(1), {
      encoding: "utf8",
      timeout,
      maxBuffer: 256 * 1024 * 1024,
    });
    return {
      returncode: done.status ?? 1,
      stdout: done.stdout ?? "",
      stderr: done.stderr ?? "",
    };
  }
  entries(absolute) {
    const path = this.path(absolute);
    return existsSync(path) && statSync(path).isDirectory() ? readdirSync(path).sort() : [];
  }
  /** Mode, owner and kind without following a link, or undefined when nothing is there. */
  stat(absolute) {
    try {
      const found = lstatSync(this.path(absolute));
      return {
        mode: found.mode & 0o7777,
        uid: found.uid,
        directory: found.isDirectory(),
        link: found.isSymbolicLink(),
      };
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    }
  }
}

function must(system, argv, why) {
  const done = system.run(argv, { timeout: 600000 });
  if (done.returncode !== 0) {
    const detail = (done.stderr || done.stdout).trim().slice(-500);
    throw new Error(`${why} failed (${argv.join(" ")}): ${detail}`);
  }
  return done;
}

/** cp's words when a folder and a file or link of the same name meet. What is there stays. */
const ONLY_CONFLICTS = /^(cp: cannot overwrite (non-)?directory .*\n?)+$/;

const asAccount = (account, argv) => [
  "setpriv",
  `--reuid=${account.uid}`,
  `--regid=${account.gid}`,
  "--init-groups",
  "--reset-env",
  "--",
  ...argv,
];

function passwd(system, name) {
  const found = system.run(["getent", "passwd", name]);
  if (found.returncode !== 0 || !found.stdout.trim()) return undefined;
  const [, , uid, gid, , home] = found.stdout.trim().split(":");
  return { name, uid: Number(uid), gid: Number(gid), home };
}

const groupsOf = (system, name) =>
  must(system, ["id", "-nG", name], `Reading the groups of ${name}`).stdout.trim().split(/\s+/);

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (!["plan", "apply", "check", "remove"].includes(command))
    throw new Error(
      "Usage: user-isolation.mjs plan|apply|check|remove --service NAME --app-base DIR",
    );
  const options = { command, members: {} };
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value.`);
    if (flag === "--service") options.service = value;
    else if (flag === "--app-base") options.appBase = value;
    else if (flag === "--shared") options.shared = value;
    else if (flag === "--member") Object.assign(options.members, parseMembers(value));
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!options.service || !options.appBase?.startsWith("/"))
    throw new Error("Give --service NAME and an absolute --app-base DIR.");
  return options;
}

function parseMembers(text) {
  const members = {};
  for (const part of (text ?? "").split(",").map((item) => item.trim())) {
    if (!part) continue;
    const [email, account, ...more] = part.split("=").map((item) => item.trim());
    if (!email?.includes("@") || !account || more.length)
      throw new Error(`Write each member as EMAIL=ACCOUNT, not "${part}".`);
    members[email.toLowerCase()] = account;
  }
  return members;
}

/** Everything the steps depend on, read from the host and app.env. */
export function readSettings(system, options) {
  const appBase = resolve(options.appBase);
  const envFile = join(appBase, "shared", "app.env");
  const text = system.read(envFile);
  if (text === null) throw new Error(`${envFile} is missing.`);
  const env = parseEnv(text);
  const current = join(appBase, "current");
  const at = (path) => (path ? resolve(current, path) : undefined);
  const database = at(env.APP_DATABASE);
  if (!database) throw new Error(`${envFile} sets no APP_DATABASE.`);
  const workspaceRoot = at(env.WILDBOTS_WORKSPACE_ROOT) ?? join(dirname(database), "harness");

  const service = passwd(system, options.service);
  if (!service || service.uid === 0)
    throw new Error(`${options.service} is not a service account.`);
  const shared = options.shared ?? (env.WILDBOTS_SHARED_OS_USER?.trim() || DEFAULT_SHARED);
  const members = { ...parseMembers(env.WILDBOTS_MEMBER_OS_USERS), ...options.members };
  const names = [...new Set([shared, ...Object.values(members)])];
  for (const name of names) {
    if (!ACCOUNT_NAME.test(name)) throw new Error(`"${name}" is not a valid account name.`);
    if (name === options.service) throw new Error(`${name} is the account the app runs as.`);
    const existing = passwd(system, name);
    const why = accountRefusal(
      name,
      existing && { uid: existing.uid, groups: groupsOf(system, name) },
    );
    if (why) throw new Error(`${name} is ${why}.`);
  }

  const runtime = join(appBase, "runtime");
  const buns = system
    .entries(runtime)
    .filter((entry) => /^bun-v\d+\.\d+\.\d+$/.test(entry))
    .map((entry) => join(runtime, entry, "bun"))
    .filter((path) => system.stat(path));
  if (!buns.length) throw new Error(`No Bun is installed under ${runtime}.`);
  for (const bun of buns) {
    if (!SUDOERS_PATH.test(bun)) throw new Error(`${bun} cannot be written into a sudo rule.`);
    // The app starts the file a link points to, which the rule for the link does not name.
    if (system.stat(bun).link) throw new Error(`${bun} is a link. Put the Bun binary there.`);
  }

  const stateDirectory = at(env.COMPUTER_STATE_DIR);
  /** What no assistant account may open. Folders close everything inside them. */
  const secrets = [
    envFile,
    database,
    `${database}-wal`,
    `${database}-shm`,
    at(env.APP_BACKUP_DIR),
    stateDirectory,
    // The app's own default, which holds the shared browser's signed-in profile.
    at(env.COMPUTER_DESKTOP_DIR) ?? join(dirname(database), "computer"),
    at(env.COMPUTER_TERMINAL_CWD),
    at(env.DIRECT_TLS_DIR) ?? join(dirname(database), "direct-tls"),
    at(env.APNS_PRIVATE_KEY_FILE),
    at(env.HEADNET_VAULT_PASSWORD_FILE),
  ].filter((path) => path && system.stat(path));

  return {
    appBase,
    env,
    database,
    workspaceRoot,
    service,
    shared,
    members,
    accounts: names,
    buns,
    secrets: [...new Set(secrets)],
  };
}

const ancestors = (path) => {
  const found = [];
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    found.unshift(folder);
    if (folder === dirname(folder)) return found;
  }
};

/**
 * The folders an account must pass through to reach its Bun and workspace, from the first one
 * that is closed to it (or the service user's home) downwards. Passing is all it may do there:
 * everything else in them is shut to the group, now and for anything created later.
 */
export function passage(system, settings) {
  const folders = new Set();
  for (const target of [...settings.buns, settings.workspaceRoot]) {
    let inside = false;
    for (const folder of ancestors(target)) {
      const found = system.stat(folder);
      if (!found) break;
      inside ||= folder === settings.service.home || !(found.mode & 0o001);
      if (inside) folders.add(folder);
    }
  }
  return [...folders].sort((a, b) => a.localeCompare(b));
}

/** Entries beside the passage that any account could open once it can pass through. */
export function exposed(system, settings) {
  const folders = passage(system, settings);
  const needed = new Set([...folders, settings.workspaceRoot, ...settings.buns]);
  return folders.flatMap((folder) =>
    system
      .entries(folder)
      .map((entry) => join(folder, entry))
      .filter((path) => {
        if (needed.has(path)) return false;
        const found = system.stat(path);
        return Boolean(found && !found.link && found.mode & 0o007);
      }),
  );
}

export function sudoers(settings) {
  return `# Managed by agent-interface .agents/tools/user-isolation.mjs. Do not edit.
# Lets the app start the pinned Bun as an assistant account. Run apply after placing a new Bun.
${settings.service.name} ALL=(${settings.accounts.join(",")}) NOPASSWD: SETENV: ${settings.buns.join(", ")}
`;
}

/** Which account each assistant's existing files belong to, read as the service user. */
function assistants(system, settings) {
  if (!system.stat(settings.database)) return [];
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const rows = db.prepare(
      "SELECT b.id,b.shared,b.owner_os_user AS osUser,u.email FROM managed_bots b " +
      "LEFT JOIN users u ON u.id=b.owner_id WHERE b.archived_at IS NULL").all();
    console.log(JSON.stringify(rows));`;
  const done = must(
    system,
    asAccount(settings.service, [
      process.execPath,
      "--disable-warning=ExperimentalWarning",
      "-e",
      script,
      settings.database,
    ]),
    "Listing assistants",
  );
  return JSON.parse(done.stdout.trim() || "[]")
    .filter((row) => ASSISTANT_ID.test(row.id))
    .map((row) => ({
      id: row.id,
      shared: Boolean(row.shared),
      account: assistantAccount(
        {
          shared: Boolean(row.shared),
          savedAccount: row.osUser,
          ownerEmail: row.email ?? undefined,
        },
        { sharedOsUser: settings.shared, memberOsUsers: settings.members },
      ),
    }));
}

const workspacesOf = (settings) => join(settings.workspaceRoot, "workspaces");
/** Written beside an assistant's folders: "copying ACCOUNT" while at work, then "copied ACCOUNT". */
const copyRecord = (botDirectory) => join(botDirectory, "server.copy");

/** A real folder, never a link to one. */
const folderAt = (system, path) => Boolean(system.stat(path)?.directory);

/**
 * Whether anything from `from` is in `to`, and whether any of it still belongs to someone else.
 * Links are never passed through.
 */
function compare(system, from, to, uid, found = { present: false, foreign: false }) {
  for (const entry of system.entries(from)) {
    const [source, copy] = [system.stat(join(from, entry)), system.stat(join(to, entry))];
    if (!copy) continue;
    found.present = true;
    if (copy.uid !== uid) found.foreign = true;
    if (source.directory && copy.directory)
      compare(system, join(from, entry), join(to, entry), uid, found);
  }
  return found;
}

/**
 * What the files an assistant had before isolation still need. They are copied once: to one
 * account, and never again after that, so a later owner does not inherit them.
 *
 *   done     copied, or nothing to copy
 *   blocked  something that is not a folder is in the way
 *   copy     the account's folder is empty
 *   finish   some of it is there, from a run that stopped part way
 *   record   a complete copy from before these records were kept
 */
function copyState(system, botDirectory, account) {
  const from = join(botDirectory, "server");
  const to = join(botDirectory, `owner-${account}`);
  if (!folderAt(system, botDirectory) || !folderAt(system, from)) return "done";
  if (!system.entries(from).length) return "done";
  const record = system.stat(copyRecord(botDirectory));
  const text = record && !record.link ? (system.read(copyRecord(botDirectory)) ?? "") : "";
  if (text.startsWith("copied ")) return "done";
  if (system.stat(to) && !folderAt(system, to)) return "blocked";
  if (!system.entries(to).length) return "copy";
  if (text.startsWith("copying ")) return "finish";
  const found = compare(system, from, to, passwd(system, account)?.uid);
  return found.present && !found.foreign ? "record" : "finish";
}

/** Each live assistant that runs as one of the accounts here, with what its old files need. */
function copies(system, settings) {
  return assistants(system, settings).flatMap((bot) => {
    if (!bot.account || !settings.accounts.includes(bot.account)) return [];
    const directory = join(workspacesOf(settings), bot.id);
    return [{ ...bot, directory, state: copyState(system, directory, bot.account) }];
  });
}

/**
 * Root only ever writes into a staging folder no assistant can open. What has to go into a folder
 * the assistant can change is put there by the assistant's own account.
 */
function copySteps(system, settings, bot, add) {
  const { account, directory, state } = bot;
  const { service } = settings;
  const from = join(directory, "server");
  const to = join(directory, `owner-${account}`);
  const staging = join(directory, `staging-${account}`);
  const keep = `u:${service.name}:rwX`;
  const owned = `${account}:${account}`;
  const user = passwd(system, account) ?? { uid: account, gid: account };
  const record = (text) =>
    add(`Note that the files of assistant ${bot.id} are ${text}`, undefined, {
      marker: { path: copyRecord(directory), text: `${text}\n` },
    });
  const reach = () => {
    for (const folder of [settings.workspaceRoot, workspacesOf(settings), directory])
      add(`Let ${account} pass through ${folder}`, ["setfacl", "-m", `u:${account}:--x`, folder]);
    add(`Let ${account} use ${to}`, ["setfacl", "-m", `u:${account}:rwx`, to]);
  };
  const asAssistant = (what, argv, extra) => add(what, asAccount(user, argv), extra);

  // On what the account itself owns, as that account, so no link can point the rule elsewhere.
  const shareWithApp = () => {
    const mine = ["find", to, "-mindepth", "1", "-user", account];
    asAssistant("Keep the app's access to the copy", [
      ...[...mine, "!", "-type", "l", "-exec", "setfacl", "-m", keep, "{}", "+"],
    ]);
    asAssistant("And to what is added there", [
      ...[...mine, "-type", "d", "-exec", "setfacl", "-d", "-m", keep, "{}", "+"],
    ]);
  };

  if (state === "record") {
    reach();
    shareWithApp();
    add(`Note the copy ${to} for remove`, ["chown", "-h", `${service.name}:`, to], { acl: to });
    record(`copied for ${account}`);
    return;
  }

  record(`copying for ${account}`);
  add("Clear what an interrupted run staged", ["rm", "-rf", "--", staging]);
  add(`Copy the files of assistant ${bot.id} for ${account}`, [
    "cp",
    "-a",
    "--reflink=auto",
    "-T",
    from,
    staging,
  ]);
  add("Keep others out of the copy while it is made", ["chmod", "700", staging]);
  // The folder itself stays the app's, which sets its access rules when the assistant runs. Only
  // what is inside changes owner, so the assistant can manage its own files.
  add(`Give the copied files to ${account}`, [
    ...["find", staging, "-mindepth", "1", "-maxdepth", "1"],
    ...["-exec", "chown", "-R", "-h", owned, "{}", "+"],
  ]);
  add("Keep the app's access to the copy", ["setfacl", "-R", "-P", "-m", keep, staging]);
  add("And to what is added there", ["setfacl", "-R", "-P", "-d", "-m", keep, staging]);

  if (state === "copy") {
    // One rename, so the assistant's folder holds either all of it or nothing.
    add(`Put the copy in place as ${to}`, ["mv", "-T", staging, to], { acl: to });
  } else {
    add(`Make sure ${to} belongs to the app`, ["chown", "-h", `${service.name}:`, to], { acl: to });
    // Only the copy itself runs as root, so a root file here is one it was part way through.
    add("Set aside half written files", [
      ...["find", to, "-type", "f", "-user", "root"],
      ...["-execdir", "mv", "-n", "-T", "--", "{}", "{}.unfinished", ";"],
    ]);
    for (const owner of ["0", String(service.uid)])
      add(`Give ${account} what was copied but never handed over`, [
        ...["find", to, "-mindepth", "1", "-maxdepth", "1"],
        ...["-exec", "chown", "-R", "-h", `--from=${owner}`, owned, "{}", "+"],
      ]);
    reach();
    add(`Let ${account} read the staged copy`, ["setfacl", "-m", `u:${account}:r-x`, staging]);
    // Links, not rewrites: each missing file appears whole, and nothing there is replaced.
    asAssistant(
      `Add the files missing from ${to}`,
      [
        ...["find", staging, "-mindepth", "1", "-maxdepth", "1"],
        ...["-exec", "cp", "-RPl", "--update=none", "-t", to, "{}", "+"],
      ],
      { conflicts: true },
    );
    shareWithApp();
    add("Remove the staged copy", ["rm", "-rf", "--", staging]);
  }
  record(`copied for ${account}`);
}

/** The ordered changes. Every command is safe to repeat. */
export function steps(system, settings) {
  const { service, accounts } = settings;
  const list = [];
  const add = (what, argv, extra = {}) => list.push({ what, argv, ...extra });
  const group = `g:${GROUP}`;

  const missing = ["setfacl", "nft", "sudo", "visudo"].filter(
    (tool) => system.run(["sh", "-c", `command -v ${tool}`]).returncode !== 0,
  );
  if (missing.length)
    add("Install the packages this needs", ["apt-get", "install", "-y", "acl", "nftables", "sudo"]);
  if (system.run(["getent", "group", GROUP]).returncode !== 0)
    add("Create the group every assistant account joins", ["groupadd", GROUP]);
  for (const name of accounts) {
    const existing = passwd(system, name);
    if (existing) add(`Put ${name} in ${GROUP}`, ["usermod", "-aG", GROUP, name]);
    else
      add(`Create ${name}, with no password`, [
        "useradd",
        "--create-home",
        "--user-group",
        "--groups",
        GROUP,
        "--shell",
        "/bin/bash",
        "--comment",
        "WildBots assistant",
        name,
      ]);
    add(`Close the home of ${name}`, ["chmod", "700", existing?.home ?? `/home/${name}`]);
  }

  for (const path of settings.secrets) {
    const found = system.stat(path);
    if (found.mode & 0o007)
      add(`Stop other accounts opening ${path}`, ["chmod", "o-rwx", path], {
        mode: { path, was: found.mode },
      });
  }

  const beside = exposed(system, settings);
  for (const folder of passage(system, settings)) {
    add(
      `Let assistant accounts pass through ${folder}`,
      ["setfacl", "-m", `${group}:--x`, folder],
      {
        acl: folder,
      },
    );
    add(
      `Shut what is created in ${folder} later`,
      ["setfacl", "-d", "-m", `${group}:---`, folder],
      {
        acl: folder,
      },
    );
  }
  for (const path of beside)
    add(`Shut ${path} to assistant accounts`, ["setfacl", "-m", `${group}:---`, path], {
      acl: path,
    });
  for (const bun of settings.buns)
    add(`Let assistant accounts run ${bun}`, ["setfacl", "-m", `${group}:r-x`, bun], { acl: bun });

  add(`Allow ${service.name} to start the pinned Bun as ${accounts.join(", ")}`, undefined, {
    sudoers: sudoers(settings),
  });

  // Files an assistant writes must stay readable and removable by the app.
  const keep = `u:${service.name}:rwX`;
  const workspaces = workspacesOf(settings);
  if (system.stat(workspaces)) {
    add(
      "Keep the app's access to what assistants write",
      ["setfacl", "-d", "-m", keep, workspaces],
      {
        acl: workspaces,
      },
    );
    // Never through a link: setfacl would change whatever it points to.
    for (const bot of system.entries(workspaces))
      if (folderAt(system, join(workspaces, bot)))
        add(
          `Keep the app's access under ${bot}`,
          ["setfacl", "-d", "-m", keep, join(workspaces, bot)],
          { acl: join(workspaces, bot) },
        );
  }
  for (const bot of copies(system, settings))
    if (bot.state !== "done" && bot.state !== "blocked") copySteps(system, settings, bot, add);

  add("Block the cloud metadata address for the app and every assistant account", undefined, {
    floor: true,
  });
  return list;
}

export function describe(list) {
  return list
    .map((step, index) => {
      const detail = step.argv
        ? `  $ ${step.argv.join(" ")}`
        : step.marker
          ? `  write ${step.marker.path}: ${step.marker.text.trim()}`
          : step.sudoers
            ? `  write ${SUDOERS} (checked with visudo):\n${step.sudoers.replace(/^/gm, "    ").trimEnd()}`
            : "  metadata-egress-floor.mjs install";
      return `${index + 1}. ${step.what}\n${detail}`;
    })
    .join("\n");
}

function readManifest(system) {
  return JSON.parse(system.read(MANIFEST) ?? '{"acls":[],"modes":{}}');
}

function writeSudoers(system, text) {
  const staged = `${SUDOERS}.check`;
  system.write(staged, text, 0o440);
  try {
    must(system, ["visudo", "-c", "-f", system.path(staged)], "Checking the sudo rule");
  } finally {
    system.remove(staged);
  }
  system.write(SUDOERS, text, 0o440);
}

/** A link planted where the record goes is replaced, never written through. */
function writeRecord(system, { path, text }) {
  const target = system.path(path);
  const staged = `${target}.new`;
  rmSync(staged, { force: true });
  writeFileSync(staged, text, { flag: "wx", mode: 0o644 });
  renameSync(staged, target);
}

function runStep(system, step) {
  if (!step.conflicts) return void must(system, step.argv, step.what);
  const done = system.run(step.argv, { timeout: 600000 });
  if (done.returncode === 0) return;
  if (!ONLY_CONFLICTS.test(done.stderr)) return void must(system, step.argv, step.what);
  console.warn(`Kept what is already there, so these were not copied:\n${done.stderr.trim()}`);
}

export function apply(system, settings) {
  system.requireRoot();
  const list = steps(system, settings);
  const manifest = readManifest(system);
  for (const step of list) {
    // Recorded before the change, so an interrupted run can still be undone.
    if (step.acl && !manifest.acls.includes(step.acl)) manifest.acls.push(step.acl);
    if (step.mode) manifest.modes[step.mode.path] ??= step.mode.was;
    if (step.acl || step.mode) system.write(MANIFEST, `${JSON.stringify(manifest)}\n`, 0o600);
    if (step.argv) runStep(system, step);
    else if (step.marker) writeRecord(system, step.marker);
    else if (step.sudoers) writeSudoers(system, step.sudoers);
    else floor.install(system, settings.service.name, settings.service.uid);
  }
  return list;
}

/** Why each account does not isolate, in plain words. Empty when everything holds. */
export function check(system, settings) {
  system.requireRoot();
  const problems = [];
  const warnings = [];
  if (system.read(SUDOERS) !== sudoers(settings))
    problems.push(
      "The sudo rule does not list the installed Bun versions and accounts. Run apply.",
    );
  const workspaces = join(settings.workspaceRoot, "workspaces");
  const private_ = [...settings.secrets, ...exposed(system, settings)];

  for (const name of settings.accounts) {
    const account = passwd(system, name);
    if (!account) {
      problems.push(`The account ${name} does not exist.`);
      continue;
    }
    if (!groupsOf(system, name).includes(GROUP)) problems.push(`${name} is not in ${GROUP}.`);
    const home = system.stat(account.home);
    if (!home || home.mode & 0o077) problems.push(`${account.home} is open to other accounts.`);

    for (const bun of settings.buns) {
      const started = system.run(
        asAccount(settings.service, ["sudo", "-n", "-u", name, "--", bun, "-e", "0"]),
      );
      if (started.returncode !== 0)
        problems.push(`The app cannot run ${bun} as ${name}: ${started.stderr.trim().slice(-200)}`);
    }

    const otherWorkspaces = system.entries(workspaces).flatMap((bot) =>
      system
        .entries(join(workspaces, bot))
        .filter((folder) => folder !== `owner-${name}` && folder !== "server.copy")
        .map((folder) => join(workspaces, bot, folder)),
    );
    const otherHomes = settings.accounts
      .filter((other) => other !== name)
      .flatMap((other) => passwd(system, other)?.home ?? []);
    const readable = must(
      system,
      asAccount(account, [
        "sh",
        "-c",
        'for p; do if [ -r "$p" ] || { [ -d "$p" ] && [ -x "$p" ]; }; then echo "$p"; fi; done',
        "sh",
        ...private_,
        ...otherWorkspaces,
        ...otherHomes,
        settings.service.home,
      ]),
      `Testing what ${name} can read`,
    )
      .stdout.split("\n")
      // Passing through the service home is meant; listing or reading it is not.
      .filter((path) => path && path !== settings.service.home);
    for (const path of readable) problems.push(`${name} can open ${path}.`);
    const listing = system.run(asAccount(account, ["ls", settings.service.home]));
    if (listing.returncode === 0) problems.push(`${name} can list ${settings.service.home}.`);

    const found = system.run(
      asAccount(account, [
        "sh",
        "-c",
        // Starting it matters: npm CLIs need a Node the account can reach, not only their own file.
        'PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"; for c; do command -v "$c" >/dev/null && timeout 30 "$c" --version </dev/null >/dev/null 2>&1 && echo "$c"; done; true',
        "sh",
        ...CLIS,
      ]),
      { timeout: 180000 },
    );
    const available = found.stdout.split("\n").filter(Boolean);
    const absent = CLIS.filter((cli) => !available.includes(cli));
    if (!available.length)
      problems.push(`No assistant CLI starts as ${name}. Is Node installed for it too?`);
    else if (absent.length) warnings.push(`${name} cannot run: ${absent.join(", ")}.`);
  }

  for (const bot of copies(system, settings)) {
    if (bot.state === "copy" || bot.state === "finish")
      problems.push(
        `The files of assistant ${bot.id} are not all copied for ${bot.account}. Stop the app and run apply.`,
      );
    if (bot.state === "blocked")
      problems.push(`${bot.directory}/owner-${bot.account} is not a folder. Move it aside.`);
    if (bot.shared) continue;
    for (const other of settings.accounts) {
      const folder = join(bot.directory, `owner-${other}`);
      if (other !== bot.account && folderAt(system, folder) && system.entries(folder).length)
        warnings.push(
          `Assistant ${bot.id} belongs to one person, and ${folder} holds files of its that ${other} can read. Remove what should not be there.`,
        );
    }
  }

  // It throws when the floor was never installed, which an interrupted apply leaves behind.
  let floorProblems;
  try {
    floorProblems = floor.check(system, settings.service.name).problems;
  } catch (error) {
    floorProblems = [error.message];
  }
  if (floorProblems.length)
    problems.push(`The metadata egress floor check failed: ${floorProblems.join(" ")}`);
  if (settings.env.WILDBOTS_SHARED_OS_USER?.trim() !== settings.shared)
    warnings.push("app.env does not switch isolation on yet.");
  return { ok: !problems.length, problems, warnings };
}

/**
 * Takes away apply's access rules, including the copies that files and folders created since have
 * inherited. Each default ACL under these folders that names the group came from apply, so the
 * whole default goes, and new files follow the umask again.
 */
function clearRules(system, paths) {
  const tops = paths.filter(
    (path) => !paths.some((other) => other !== path && path.startsWith(`${other}/`)),
  );
  for (const top of tops) {
    const listing = must(system, ["getfacl", "-R", "-P", "-p", "--", top], `Listing ${top}`);
    const inherited = [];
    let file;
    for (const line of listing.stdout.split("\n")) {
      if (line.startsWith("# file: "))
        file = line
          .slice("# file: ".length)
          .replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
      else if (line.startsWith(`default:group:${GROUP}:`)) inherited.push(file);
    }
    for (let at = 0; at < inherited.length; at += 500)
      must(system, ["setfacl", "-k", "--", ...inherited.slice(at, at + 500)], "Clearing defaults");
    must(system, ["setfacl", "-R", "-P", "-x", `g:${GROUP}`, "--", top], `Clearing ${top}`);
  }
  // Defaults that keep the app's own access name only the app, so they are removed by path.
  for (const path of paths)
    if (system.stat(path).directory)
      must(system, ["setfacl", "-k", "--", path], `Clearing ${path}`);
}

export function remove(system, settings) {
  system.requireRoot();
  if (
    settings.env.WILDBOTS_USER_ISOLATION === "true" ||
    settings.env.WILDBOTS_SHARED_OS_USER?.trim() ||
    settings.env.WILDBOTS_MEMBER_OS_USERS?.trim()
  )
    throw new Error(
      "app.env still turns isolation on. Remove WILDBOTS_USER_ISOLATION, WILDBOTS_SHARED_OS_USER and WILDBOTS_MEMBER_OS_USERS, restart the app, then remove.",
    );
  const manifest = readManifest(system);
  const done = [];
  if (system.remove(SUDOERS)) done.push(`Removed ${SUDOERS}`);
  clearRules(
    system,
    manifest.acls.filter((path) => system.stat(path)),
  );
  if (manifest.acls.length) done.push("Removed the access rules apply added");
  for (const [path, was] of Object.entries(manifest.modes)) {
    if (!system.stat(path)) continue;
    must(system, ["chmod", was.toString(8), path], `Restoring ${path}`);
    done.push(`Restored the mode of ${path}`);
  }
  // The group, not the command line, says who was put in it. The floor is rebuilt from it.
  const listed = system.run(["getent", "group", GROUP]);
  const members = listed.returncode === 0 ? (listed.stdout.trim().split(":")[3] ?? "") : "";
  const accounts = [...new Set([...settings.accounts, ...members.split(",").filter(Boolean)])];
  for (const name of accounts)
    if (passwd(system, name) && groupsOf(system, name).includes(GROUP))
      must(system, ["gpasswd", "-d", name, GROUP], `Taking ${name} out of ${GROUP}`);
  if (system.read(floor.RULES) !== null) {
    floor.install(system, settings.service.name, settings.service.uid);
    done.push("The metadata egress floor now covers the app's account only");
  }
  system.remove(MANIFEST);
  done.push(
    `Kept the accounts ${accounts.join(", ")}, their homes and the copied workspaces. Delete an account with: userdel -r NAME`,
  );
  return done;
}

export function main(argv = process.argv.slice(2), system = new System()) {
  const options = parseArguments(argv);
  const settings = readSettings(system, options);
  if (options.command === "plan") {
    console.log(describe(steps(system, settings)));
    console.log(`\nNothing was changed. After apply and check, add to shared/app.env and restart:
WILDBOTS_SHARED_OS_USER=${settings.shared}
WILDBOTS_MEMBER_OS_USERS=${Object.entries(settings.members)
      .map((pair) => pair.join("="))
      .join(",")}`);
    return 0;
  }
  if (options.command === "apply") {
    console.log(describe(apply(system, settings)));
    console.log("\nApplied. Now run check.");
    return 0;
  }
  if (options.command === "remove") {
    console.log(remove(system, settings).join("\n"));
    return 0;
  }
  const result = check(system, settings);
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
