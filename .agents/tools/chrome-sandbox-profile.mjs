#!/usr/bin/env node
/**
 * Lets one Chrome binary use its sandbox on hosts where AppArmor restricts unprivileged user
 * namespaces, as Ubuntu 23.10 and newer do. Run on the host with sudo.
 *
 *   install --binary PATH          Write and load an AppArmor profile that grants `userns` to
 *                                  exactly that binary. Idempotent; run again with the new path
 *                                  after a browser update moves it.
 *   check [--binary PATH] [--user NAME]
 *                                  Confirm the profile is intact, loaded and covers PATH, and with
 *                                  --user that the browser starts sandboxed as that user.
 *   remove                         Unload and delete the profile. Deletes only this tool's file.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROFILE = "wildbots-chrome";
export const PROFILE_DIR = "/etc/apparmor.d";
export const PROFILE_FILE = `${PROFILE_DIR}/${PROFILE}`;
export const LOADED = "/sys/kernel/security/apparmor/profiles";
export const HEADER =
  "# Managed by agent-interface .agents/tools/chrome-sandbox-profile.mjs. Do not edit.";

// Kept in step with the server's probe in src/server/harness/chrome-sandbox.ts.
export const BLOCKED =
  /No usable sandbox|SUID sandbox helper binary|Failed to move to new namespace|FATAL:[^\]\n]*(?:sandbox|zygote_host|credentials\.cc)/;

/** AppArmor reads these as pattern syntax or quoting, so a path holding one could match more. */
const UNSAFE_PATH = /[*?[\]{}"\\^@\p{Cc}]/u;

export function profile(binary) {
  if (!binary.startsWith("/") || UNSAFE_PATH.test(binary))
    throw new Error(`Refusing a path AppArmor would not match exactly: ${JSON.stringify(binary)}`);
  return `${HEADER}
# Lets this one browser build create the user namespaces its sandbox needs. Nothing else gains them.
abi <abi/4.0>,
include <tunables/global>

profile ${PROFILE} "${binary}" flags=(unconfined) {
  userns,

  include if exists <local/${PROFILE}>
}
`;
}

export function installedBinary(text) {
  return new RegExp(`^profile ${PROFILE} "([^"]+)" `, "m").exec(text ?? "")?.[1] ?? null;
}

export class System {
  constructor(root = "/") {
    this.root = root;
  }
  path(absolute) {
    return join(this.root, absolute.replace(/^\/+/, ""));
  }
  run(argv, { timeout = 60000, cwd } = {}) {
    const res = spawnSync(argv[0], argv.slice(1), {
      encoding: "utf8",
      timeout,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      returncode: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: [res.stderr, res.error?.message].filter(Boolean).join("\n"),
    };
  }
  read(absolute) {
    const p = this.path(absolute);
    return existsSync(p) && statSync(p).isFile() ? readFileSync(p, "utf8") : null;
  }
  write(absolute, text) {
    const p = this.path(absolute);
    mkdirSync(dirname(p), { recursive: true });
    const staged = `${p}.new`;
    writeFileSync(staged, text, "utf8");
    chmodSync(staged, 0o644);
    renameSync(staged, p);
  }
  remove(absolute) {
    rmSync(this.path(absolute), { force: true });
  }
  list(absolute) {
    const p = this.path(absolute);
    return existsSync(p) ? readdirSync(p) : [];
  }
  /** The file a launch of `absolute` really runs, following symlinks. */
  binary(absolute) {
    let found;
    try {
      found = realpathSync(this.path(absolute));
    } catch {
      throw new Error(`No browser at ${absolute}.`);
    }
    const stat = statSync(found);
    if (!stat.isFile() || !(stat.mode & 0o111)) throw new Error(`${absolute} is not a program.`);
    const magic = Buffer.alloc(4);
    const fd = openSync(found, "r");
    try {
      readSync(fd, magic, 0, 4, 0);
    } finally {
      closeSync(fd);
    }
    if (magic.toString("latin1") !== "\u007fELF")
      throw new Error(
        `${absolute} is a launcher script, not the browser itself. Pass the browser's own binary, for example chrome-linux64/chrome.`,
      );
    const root = realpathSync(this.root);
    return root === "/" ? found : found.slice(root.length);
  }
  /** Whether someone other than root can replace the file, or a folder above it. */
  replaceable(absolute) {
    for (let path = absolute; path !== "/"; path = dirname(path)) {
      const stat = statSync(this.path(path));
      if (stat.uid !== 0 || stat.mode & 0o022) return true;
    }
    return false;
  }
  requireRoot() {
    if (typeof process.geteuid === "function" && process.geteuid() !== 0)
      throw new Error("Run this with sudo: it loads an AppArmor profile.");
  }
}

function must(system, argv, why) {
  const done = system.run(argv);
  if (done.returncode !== 0)
    throw new Error(
      `${why} failed (${argv.join(" ")}): ${(done.stderr || done.stdout).trim().slice(-500)}`,
    );
  return done;
}

function owned(system) {
  const text = system.read(PROFILE_FILE);
  if (text !== null && !text.startsWith(HEADER))
    throw new Error(`${PROFILE_FILE} was not written by this tool; nothing was changed.`);
  return text;
}

export function isLoaded(system) {
  return (system.read(LOADED) ?? "").split("\n").some((line) => line.startsWith(`${PROFILE} (`));
}

/** Another profile that already names the binary, such as the one Ubuntu ships for Google Chrome. */
export function otherProfile(system, binary) {
  return system
    .list(PROFILE_DIR)
    .filter((name) => !name.startsWith(PROFILE))
    .map((name) => `${PROFILE_DIR}/${name}`)
    .find((path) => {
      const text = system.read(path);
      return text
        ?.split("\n")
        .some(
          (line) =>
            /^\s*(?:profile\s|\/)/.test(line) &&
            line.split(/[\s"]+/).includes(binary) &&
            line.includes("{"),
        );
    });
}

const warningsFor = (system, binary) =>
  system.replaceable(binary)
    ? [
        `${binary} can be replaced by an account other than root, which could then use the same permission. A root-owned browser install avoids that.`,
      ]
    : [];

export function install(system, path) {
  system.requireRoot();
  const binary = system.binary(path);
  const text = profile(binary);
  owned(system);
  const existing = otherProfile(system, binary);
  if (existing)
    throw new Error(
      `${existing} already covers ${binary}; two profiles for one program conflict. Nothing was changed.`,
    );
  const staged = `${PROFILE_FILE}.check`;
  system.write(staged, text);
  try {
    must(
      system,
      ["apparmor_parser", "--skip-kernel-load", "--skip-cache", system.path(staged)],
      "Checking the profile",
    );
  } finally {
    system.remove(staged);
  }
  const changed = system.read(PROFILE_FILE) !== text;
  if (changed) system.write(PROFILE_FILE, text);
  must(
    system,
    ["apparmor_parser", "--replace", "--write-cache", system.path(PROFILE_FILE)],
    "Loading the profile",
  );
  return { installed: true, binary, changed, warnings: warningsFor(system, binary) };
}

export function remove(system) {
  system.requireRoot();
  if (owned(system) === null) return { removed: false };
  if (isLoaded(system))
    must(
      system,
      ["apparmor_parser", "--remove", system.path(PROFILE_FILE)],
      "Unloading the profile",
    );
  system.remove(PROFILE_FILE);
  return { removed: true };
}

/**
 * Asks whether a browser starts sandboxed, as `probeChromeSandbox` in the server's
 * src/server/harness/chrome-sandbox.ts does; see there for why. `launches` sends this function's
 * source to a Node process of the service user, so it can use nothing outside itself.
 */
export async function probe(binary, blockedPattern, timeoutMs = 20000) {
  const { spawn } = process.getBuiltinModule("node:child_process");
  const { mkdtempSync, rmSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const blockedOutput = new RegExp(blockedPattern);
  const directory = mkdtempSync(join(tmpdir(), "wildbots-sandbox-"));
  let stop = () => {};
  const interrupted = () => {
    stop();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    process.exit(1);
  };
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
  for (const signal of signals) process.on(signal, interrupted);
  try {
    return await new Promise((resolve) => {
      const child = spawn(
        binary,
        [
          "--headless=new",
          "--disable-gpu",
          "--disable-background-networking",
          "--no-first-run",
          "--no-default-browser-check",
          `--user-data-dir=${directory}`,
          "--remote-debugging-pipe",
          "about:blank",
        ],
        {
          detached: true,
          stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
          env: {
            PATH: "/usr/bin:/bin",
            HOME: directory,
            XDG_CONFIG_HOME: directory,
            XDG_CACHE_HOME: directory,
            TMPDIR: directory,
          },
        },
      );
      const [, , errors, commands, answers] = child.stdio;
      stop = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone, or a setuid helper, which ends with the browser.
        }
      };
      let blocked;
      let partial = "";
      let last = "";
      const read = (line) => {
        if (line.trim()) last = line.trim().slice(0, 300);
        if (!blocked && blockedOutput.test(line)) blocked = last;
      };
      errors?.setEncoding("utf8").on("data", (chunk) => {
        const lines = (partial + chunk).split("\n");
        partial = lines.pop().slice(-4096);
        lines.forEach(read);
      });
      let up = false;
      answers?.on("data", () => {
        up = true;
        stop();
      });
      for (const stream of [errors, commands, answers]) stream?.on("error", () => {});
      commands?.write('{"id":1,"method":"Browser.getVersion"}\0');
      let ending;
      const timer = setTimeout(() => {
        ending = "timed out";
        stop();
      }, timeoutMs);
      const settle = () => {
        clearTimeout(timer);
        for (const stream of [errors, commands, answers]) stream?.destroy();
        read(partial);
        if (blocked) resolve({ state: "blocked", detail: blocked });
        else if (up) resolve({ state: "works", detail: "Started with the sandbox on." });
        else resolve({ state: "unknown", detail: `The browser ${ending}. ${last}`.trim() });
      };
      child.once("error", (error) => {
        ending = `could not run: ${error.message}`;
        settle();
      });
      let exited = false;
      let drained = !errors;
      errors?.once("close", () => {
        drained = true;
        if (exited) settle();
      });
      child.once("exit", (code, signal) => {
        ending ??= `exited ${code ?? `on ${signal}`}`;
        exited = true;
        stop();
        // A helper that left the browser's process group can outlive it, holding stderr open.
        if (drained) settle();
        else setTimeout(settle, 500).unref();
      });
    });
  } finally {
    for (const signal of signals) process.off(signal, interrupted);
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Runs `probe` as the service user, away from root's environment, folder and terminal. */
export function launches(system, binary, user) {
  const script = `(${probe.toString()})(...process.argv.slice(1)).then((r) => console.log(JSON.stringify(r)))`;
  const done = system.run(
    [
      ...["runuser", "--user", user, "--", "setsid", "--wait"],
      ...["env", "-i", "PATH=/usr/bin:/bin"],
      ...[process.execPath, "-e", script, binary, BLOCKED.source],
    ],
    // Twice the probe's own limit, which is what stops the browser and deletes its files.
    { timeout: 40000, cwd: "/" },
  );
  let result;
  try {
    result = JSON.parse(done.stdout);
  } catch {
    return { ok: false, detail: `Exited ${done.returncode}: ${done.stderr.trim().slice(-300)}` };
  }
  return { ok: result.state === "works", detail: result.detail };
}

export function check(system, { path = null, user = null } = {}) {
  system.requireRoot();
  const text = owned(system);
  const installed = installedBinary(text);
  if (!installed)
    throw new Error(`The profile is not installed: ${PROFILE_FILE} is missing. Run install first.`);
  const problems = [];
  let binary = null;
  try {
    binary = system.binary(path ?? installed);
  } catch (error) {
    problems.push(error.message);
  }
  if (binary && binary !== installed)
    problems.push(`The profile covers ${installed}, not ${binary}. Run install again.`);
  const checks = {
    fileCurrent: text === profile(installed),
    loaded: isLoaded(system),
    coversBinary: binary === installed,
  };
  if (user) {
    const launch = launches(system, binary ?? installed, user);
    checks.sandboxedLaunch = launch.ok;
    if (!launch.ok) problems.push(launch.detail);
  }
  if (!checks.fileCurrent) problems.push(`${PROFILE_FILE} was edited. Run install again.`);
  if (!checks.loaded) problems.push("The profile is not loaded. Run install again.");
  return {
    ok: Object.values(checks).every(Boolean),
    binary: installed,
    checks,
    problems,
    warnings: binary ? warningsFor(system, binary) : [],
  };
}

export function main(argv = process.argv.slice(2), system = new System()) {
  const [command, ...rest] = argv;
  const usage =
    "Usage: chrome-sandbox-profile.mjs install --binary PATH | check [--binary PATH] [--user NAME] | remove";
  if (!["install", "check", "remove"].includes(command)) throw new Error(usage);
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = { "--binary": "path", "--user": "user" }[rest[i]];
    if (!flag || !rest[i + 1]) throw new Error(usage);
    options[flag] = rest[i + 1];
  }
  if (options.path) options.path = resolve(options.path);
  let result;
  if (command === "install") {
    if (!options.path) throw new Error(usage);
    result = install(system, options.path);
  } else if (command === "check") result = check(system, options);
  else result = remove(system);
  console.log(JSON.stringify(result, null, 2));
  for (const warning of result.warnings ?? []) console.error(`Warning: ${warning}`);
  return result.ok === false ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
