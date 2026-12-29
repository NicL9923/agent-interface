#!/usr/bin/env node
// Outage alerts that do not depend on the app or its push path. See docs/Backups.md.
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, statfs, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { connect } from "node:tls";
import { parseArgs, parseEnv } from "node:util";
import { listDirectory } from "./backup-lib.mjs";
import { isCompletedBackupName } from "./backup-name.mjs";

const usage = "Usage: node .agents/tools/watch-app.mjs --env FILE [--env FILE...] [--dry-run]";
const hour = 3600_000,
  day = 24 * hour;
const timeout = () => AbortSignal.timeout(15_000);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
// The app's own checks worth raising from outside. Backups and disk are measured here instead.
const appChecks = {
  database: "The app database",
  worker: "The background worker",
  scheduler: "Scheduled work",
  discovery: "Event discovery",
  receipts: "Message receipt recovery",
  webPush: "Browser notification delivery",
  apns: "iPhone and iPad notification delivery",
  metadataFloor: "The metadata egress floor",
  terminal: "The system terminal",
};

const { values } = parseArgs({
  options: {
    env: { type: "string", multiple: true },
    "dry-run": { type: "boolean", default: false },
  },
});
if (!values.env) throw new Error(usage);
const env = {};
// The first file must exist. Later ones, such as the alert settings, are optional.
for (const [index, file] of values.env.entries())
  if (!index || existsSync(file)) Object.assign(env, parseEnv(await readFile(file, "utf8")));

const number = (key, fallback) => {
  const value = Number(env[key] || fallback);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a number.`);
  return value;
};
const pingUrl = env.ALERT_PING_URL,
  webhookUrl = env.ALERT_WEBHOOK_URL;
const format = env.ALERT_WEBHOOK_FORMAT || "ntfy";
if (format !== "ntfy" && format !== "json")
  throw new Error("ALERT_WEBHOOK_FORMAT must be ntfy or json.");

/** A restart for a deploy is not an outage, so only repeated failures count. */
async function publicReadiness(url) {
  let problem;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await pause(number("ALERT_RETRY_SECONDS", 20) * 1000);
    try {
      const response = await fetch(url, { signal: timeout(), redirect: "manual" });
      const body = await response.json().catch(() => undefined);
      if (response.status === 200 && body?.ok === true) return;
      problem = `answered ${response.status}`;
    } catch (error) {
      problem = `did not answer (${error.cause?.code ?? error.name})`;
    }
  }
  return `The public readiness check ${problem}.`;
}

function certificate(url) {
  const { protocol, hostname, port } = new URL(url);
  if (protocol !== "https:") return;
  const host = hostname.replace(/^\[|\]$/g, "");
  return new Promise((done) => {
    const socket = connect({
      host,
      port: Number(port || 443),
      // TLS names a server only by host name, never by address.
      ...(isIP(host) ? {} : { servername: host }),
      timeout: 15_000,
    });
    const finish = (problem) => {
      socket.destroy();
      done(problem);
    };
    socket.on("secureConnect", () => {
      const days = Math.floor(
        (Date.parse(socket.getPeerCertificate().valid_to) - Date.now()) / day,
      );
      finish(
        days < number("ALERT_CERT_MIN_DAYS", 14)
          ? `The HTTPS certificate expires in ${days} day(s).`
          : undefined,
      );
    });
    socket.on("timeout", () => finish("The HTTPS certificate could not be checked (timeout)."));
    socket.on("error", (error) =>
      finish(`The HTTPS certificate could not be verified (${error.code ?? error.message}).`),
    );
  });
}

const validCheckStatuses = new Set(["ok", "warn", "fail", "unconfigured"]);

async function appReport({ publicFailed = false } = {}) {
  const url = env.ALERT_LOCAL_URL || `http://127.0.0.1:${env.PORT || 3000}/api/health/ready`;
  const missingLocal = () =>
    publicFailed
      ? []
      : [["local", "The local readiness checks could not be read; see readiness on the host."]];
  try {
    const response = await fetch(url, { signal: timeout() });
    if (response.status !== 200 && response.status !== 503) return missingLocal();
    const body = await response.json();
    const checks = body?.checks;
    if (
      !checks ||
      typeof checks !== "object" ||
      Array.isArray(checks) ||
      !Object.keys(checks).length
    )
      return missingLocal();
    const problems = [];
    for (const [name, label] of Object.entries(appChecks)) {
      if (!(name in checks)) continue;
      const status = checks[name]?.status;
      if (status === "ok" || status === "unconfigured") continue;
      if (status === "warn" || status === "fail") {
        problems.push([name, `${label} needs attention; see readiness on the host.`]);
      } else if (!validCheckStatuses.has(status)) {
        problems.push([
          name,
          `${label} reported an unrecognized status; see readiness on the host.`,
        ]);
      }
    }
    return problems;
  } catch {
    return missingLocal();
  }
}

const age = (at) => `${Math.round((Date.now() - at) / hour)} h`;

async function dailyBackup(directory) {
  let newest = 0;
  for (const folder of [directory, join(directory, "daily")]) {
    for (const name of (await listDirectory(folder)).filter((file) =>
      isCompletedBackupName(file),
    )) {
      const info = await stat(join(folder, name)).catch(() => undefined);
      if (info && info.isFile() && info.size > 0) newest = Math.max(newest, info.mtimeMs);
    }
  }
  if (!newest) return "There is no daily backup.";
  if (Date.now() - newest >= 36 * hour) return `The newest daily backup is ${age(newest)} old.`;
}

async function offhostBackup(directory) {
  const text = await readFile(join(directory, "offhost-status.json"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!text) return "No off-host backup has completed.";
  const { lastSuccessAt, skippedFiles } = JSON.parse(text);
  const at = Date.parse(lastSuccessAt);
  if (!(Date.now() - at < 36 * hour)) return `The newest off-host backup is ${age(at)} old.`;
  if (skippedFiles) return `The last off-host backup left out ${skippedFiles} unreadable file(s).`;
}

async function disk(directory) {
  const { bavail, bsize } = await statfs(directory);
  const free = (bavail * bsize) / 1024 ** 3;
  if (free < number("ALERT_DISK_MIN_GB", 5)) return `Only ${free.toFixed(1)} GB of disk is free.`;
}

async function findProblems() {
  const url =
    env.ALERT_CHECK_URL || (env.APP_ORIGIN && new URL("/api/health/ready", env.APP_ORIGIN).href);
  const backups = env.APP_BACKUP_DIR && resolve(env.APP_BACKUP_DIR);
  const checks = {
    public: url && (() => publicReadiness(url)),
    certificate: url && (() => certificate(url)),
    backup: backups && (() => dailyBackup(backups)),
    offhostBackup: env.OFFHOST_BACKUP_DESTINATION && backups && (() => offhostBackup(backups)),
    disk: env.APP_DATABASE && (() => disk(dirname(resolve(env.APP_DATABASE)))),
  };
  const results = await Promise.all(
    Object.entries(checks)
      .filter(([, check]) => check)
      .map(async ([name, check]) => {
        try {
          return [name, await check()];
        } catch (error) {
          return [name, `The ${name} check could not run (${error.code ?? error.name}).`];
        }
      }),
  );
  const problems = results.filter(([, problem]) => problem);
  const publicFailed = problems.some(([name]) => name === "public");
  return [...problems, ...(await appReport({ publicFailed }))];
}

async function send(title, text, recovered) {
  const headers = env.ALERT_WEBHOOK_TOKEN
    ? { authorization: `Bearer ${env.ALERT_WEBHOOK_TOKEN}` }
    : {};
  const response = await fetch(webhookUrl, {
    method: "POST",
    signal: timeout(),
    ...(format === "json"
      ? {
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ title, text, status: recovered ? "recovered" : "problem" }),
        }
      : {
          headers: {
            ...headers,
            Title: title,
            Priority: recovered ? "default" : "high",
            Tags: recovered ? "white_check_mark" : "warning",
          },
          body: text,
        }),
  });
  if (!response.ok) throw new Error(`The alert webhook answered ${response.status}.`);
}

function parseWatchState(text) {
  try {
    const parsed = JSON.parse(text);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Array.isArray(parsed.names) &&
      parsed.names.every((name) => typeof name === "string") &&
      typeof parsed.sentAt === "number" &&
      Number.isFinite(parsed.sentAt)
    ) {
      return { names: parsed.names, sentAt: parsed.sentAt };
    }
  } catch {
    // Treated like unreadable state below.
  }
  return { names: [], sentAt: 0 };
}

/** Says each new set of problems once, repeats it daily, and says when it clears. */
async function notify(problems) {
  const file = resolve(
    env.ALERT_STATE_FILE || join(homedir(), ".local", "state", "wildbots-watch.json"),
  );
  // A missing or damaged state file only means the problems are said again.
  const previous = await readFile(file, "utf8")
    .then(parseWatchState)
    .catch(() => ({ names: [], sentAt: 0 }));
  const names = problems.map(([name]) => name).sort();
  const changed = names.join() !== previous.names.join();
  const due = names.length > 0 && Date.now() - previous.sentAt >= day;
  if (!changed && !due) return;
  if (names.length)
    await send("WildBots needs attention", problems.map(([, text]) => text).join("\n"), false);
  else await send("WildBots recovered", "Every outage check passes again.", true);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.partial`, JSON.stringify({ names, sentAt: Date.now() }), {
    mode: 0o600,
  });
  await rename(`${file}.partial`, file);
}

async function main() {
  if (!values["dry-run"] && !pingUrl && !webhookUrl) {
    console.log("Alerts are off: set ALERT_PING_URL or ALERT_WEBHOOK_URL to turn them on.");
    return;
  }
  const problems = await findProblems();
  console.log(
    problems.length ? problems.map(([, text]) => text).join("\n") : "Every outage check passes.",
  );
  if (values["dry-run"]) return;
  if (webhookUrl) await notify(problems);
  // The dead-man ping: silence is the alarm, so send it only when everything passes.
  if (pingUrl && !problems.length) {
    const response = await fetch(pingUrl, { signal: timeout() });
    if (!response.ok) throw new Error(`The dead-man ping answered ${response.status}.`);
  }
}

try {
  await main();
} catch (error) {
  // Settings URLs are secrets, so only the failure itself is printed.
  console.error(error.cause?.code ?? error.message);
  process.exitCode = 1;
}
