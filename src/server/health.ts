import { readdir, readFile, stat, statfs } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { allowedIdentity, type Config } from "./config.js";
import type { Store } from "./store.js";
import type { BackgroundWorker } from "./notifications.js";
import { quietLog, type FailureTracker, type Log } from "./logging.js";
import { checkIsolation, probeAccount, type AccountProbe } from "./isolation.js";
import type { EventLoopMonitor } from "./request-log.js";
import { findChromeBinary, type SandboxProbe } from "./harness/chrome-sandbox.js";
import { backupName, isCompletedBackupName } from "../../.agents/tools/backup-name.mjs";

export type CheckStatus = "ok" | "warn" | "fail" | "unconfigured";
export interface Check {
  status: CheckStatus;
  detail: string;
}
type Name =
  | "database"
  | "worker"
  | "scheduler"
  | "discovery"
  | "receipts"
  | "webPush"
  | "apns"
  | "backup"
  | "offhostBackup"
  | "disk"
  | "metadataFloor"
  | "isolation"
  | "terminal"
  | "browserSandbox";
export type Readiness = { ok: boolean; checks: Record<Name, Check> };
export type TerminalHealth = {
  isAvailable(): Promise<boolean>;
  getReason(): Promise<string | undefined>;
};
export { backupName };
const minute = 60_000,
  hour = 60 * minute;
// Only these make the app unready. Push, backup and disk problems alert but never fail readiness.
const required: Name[] = ["database", "worker", "metadataFloor", "isolation"];
const labels: Record<Name, string> = {
  database: "The app database",
  worker: "The background worker",
  scheduler: "Scheduled work",
  discovery: "Event discovery",
  receipts: "Message receipt recovery",
  webPush: "Browser notification delivery",
  apns: "iPhone and iPad notification delivery",
  backup: "App backups",
  offhostBackup: "Off-host backups",
  disk: "Free disk space",
  metadataFloor: "The metadata egress floor",
  isolation: "Separate assistant accounts",
  terminal: "The system terminal",
  browserSandbox: "The shared browser's sandbox",
};
const ago = (ms: number) =>
  ms < 2 * minute
    ? `${Math.round(ms / 1000)} s`
    : ms < 2 * hour
      ? `${Math.round(ms / minute)} min`
      : `${Math.round(ms / hour)} h`;
const reason = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? reason(error);
const GiB = 1024 ** 3;
const gb = (bytes: number) => `${Number((bytes / GiB).toFixed(1))} GB`;
/** Minimum free space before the disk check warns. */
export const defaultMinimumFreeBytes = 5 * GiB;
export type StatFs = (path: string) => Promise<{ bavail: number; bsize: number }>;

/**
 * The cloud metadata service. The host's nftables floor (.agents/tools/metadata-egress-floor.mjs)
 * rejects the service user's connections to it, and these verdicts match that tool's.
 */
export const metadataService = { v4: "169.254.169.254", v6: "fe80::a9fe:a9fe", port: 80 } as const;
export type MetadataAttempt = { target: string; family: 4 | 6; outcome: string; ms: number };
export type MetadataProbe = () => Promise<MetadataAttempt[]>;
// Only these, arriving fast, prove the reject rule answered. A timeout, EMFILE or any other
// error proves nothing. A link-local IPv6 interface with no route cannot send at all.
const refusals = new Set(["ECONNREFUSED", "EACCES", "EPERM", "EHOSTUNREACH"]);
const noRoute = new Set(["ENETUNREACH", "EADDRNOTAVAIL", "ENODEV"]);
export const refusedWithinMs = 1000;
export function metadataVerdict({ outcome, ms }: Pick<MetadataAttempt, "outcome" | "ms">) {
  if (outcome === "connected") return "connected";
  if (refusals.has(outcome) && ms <= refusedWithinMs) return "refused";
  return noRoute.has(outcome) ? "no-route" : "inconclusive";
}
/** IPv4 metadata, plus the IPv6 address scoped to every interface with a link-local address. */
export function metadataTargets(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
) {
  const scoped = Object.entries(interfaces)
    .filter(([, addresses]) =>
      addresses?.some(
        (address) =>
          address.family === "IPv6" &&
          !address.internal &&
          address.address.toLowerCase().startsWith("fe80:"),
      ),
    )
    .map(([name]) => ({ target: `${metadataService.v6}%${name}`, family: 6 as const }));
  return [{ target: metadataService.v4, family: 4 as const }, ...scoped];
}
/** One TCP connect attempt and how it ended: connected, timeout, or the socket error code. */
export function attemptConnect(
  host: string,
  port: number,
  {
    timeoutMs = 1500,
    open = (h: string, p: number) => connect({ host: h, port: p }),
  }: { timeoutMs?: number; open?: (host: string, port: number) => Socket } = {},
) {
  const started = performance.now();
  return new Promise<{ outcome: string; ms: number }>((resolve) => {
    let socket: Socket | undefined;
    const finish = (outcome: string) => {
      clearTimeout(timer);
      socket?.destroy();
      resolve({ outcome, ms: Math.round(performance.now() - started) });
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    try {
      socket = open(host, port);
    } catch (error) {
      return finish((error as NodeJS.ErrnoException).code ?? "error");
    }
    socket.once("connect", () => finish("connected"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code ?? "error"));
  });
}
export const probeMetadata: MetadataProbe = () =>
  Promise.all(
    metadataTargets().map(async ({ target, family }) => ({
      target,
      family,
      ...(await attemptConnect(target, metadataService.port)),
    })),
  );
/** Only the production host has the floor; tests inject a probe, and development reports unconfigured. */
export const defaultMetadataProbe = (config: Config): MetadataProbe | undefined =>
  config.production ? probeMetadata : undefined;
// The minute timer always probes afresh; public requests between ticks reuse the result.
const metadataCacheMs = 50_000;
// Each check of separate accounts starts a program as every account, so good results are kept
// longer than failures, which should clear soon after an administrator fixes them.
const isolationCacheMs = 5 * minute,
  isolationRetryMs = 50_000;
// A sandbox that fails costs a browser launch to check, and public requests reach this.
const sandboxCacheMs = 5 * minute;

export class HealthMonitor {
  private metadataChecked?: { at: number; check: Check };
  private sandboxChecked?: { at: number; check: Check };
  private isolationChecked?: { at: number; check: Check };
  private incidents = new Map<Name, { since: number; alerted: boolean }>();
  private pending?: Promise<Readiness>;
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private deps: {
      store: Store;
      worker: BackgroundWorker;
      schedulerPoll?: () => number | undefined;
      config: Config;
      log?: Log;
      metadataProbe?: MetadataProbe;
      statfs?: StatFs;
      terminal?: TerminalHealth;
      /** Starts a program as an assistant's account; only used while isolation is on. */
      isolationProbe?: AccountProbe;
      /** Launches Chrome, so only the production app passes one. */
      sandboxProbe?: (binary: string) => Promise<SandboxProbe>;
    },
  ) {}
  start() {
    this.timer = setInterval(() => void this.evaluate(), minute);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
  }
  /** Concurrent callers share one evaluation. */
  evaluate(now = Date.now()): Promise<Readiness> {
    this.pending ??= this.run(now).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async run(now: number): Promise<Readiness> {
    const settle = (check: () => Check | Promise<Check>) =>
      Promise.resolve()
        .then(check)
        .catch((error): Check => ({ status: "fail", detail: reason(error) }));
    const { config, worker: delivery } = this.deps;
    const [
      database,
      worker,
      scheduler,
      discovery,
      receipts,
      webPush,
      apns,
      backup,
      offhostBackup,
      disk,
      metadataFloor,
      isolation,
      terminal,
      browserSandbox,
    ] = await Promise.all([
      settle(() => this.database()),
      settle(() => this.worker(now)),
      settle(() =>
        this.progress(now, this.deps.schedulerPoll !== undefined, this.deps.schedulerPoll?.()),
      ),
      settle(() =>
        this.progress(now, delivery.discoveryEnabled === true, delivery.discovery?.lastSuccessAt),
      ),
      settle(() => this.receipts(now)),
      settle(() => this.push("Web Push", config.vapidPublicKey, delivery.webPush, now)),
      settle(() => this.push("APNs", config.apns, delivery.apns, now)),
      settle(() => this.backup(now)),
      settle(() => this.offhostBackup(now)),
      settle(() => this.disk()),
      settle(() => this.metadataFloor(now)),
      settle(() => this.isolation(now)),
      settle(() => this.terminal()),
      settle(() => this.browserSandbox(now)),
    ]);
    const checks = {
      database,
      worker,
      scheduler,
      discovery,
      receipts,
      webPush,
      apns,
      backup,
      offhostBackup,
      disk,
      metadataFloor,
      isolation,
      terminal,
      browserSandbox,
    };
    this.track(checks, now);
    return { ok: required.every((name) => checks[name].status !== "fail"), checks };
  }
  private database(): Check {
    this.deps.store.ping();
    return { status: "ok", detail: "Responding" };
  }
  private progress(now: number, enabled: boolean, last?: number): Check {
    if (!enabled) return { status: "unconfigured", detail: "Not running" };
    if (last === undefined && now - this.deps.worker.createdAt < 2 * minute)
      return { status: "ok", detail: "Starting" };
    return {
      status: last === undefined || now - last >= 2 * minute ? "warn" : "ok",
      detail:
        last === undefined
          ? "No successful poll since start"
          : `Last successful poll ${ago(now - last)} ago`,
    };
  }
  private receipts(now: number): Check {
    const oldest = this.deps.store.submissions.oldestUncertain(now - 24 * hour);
    if (oldest === null) return { status: "ok", detail: "No outstanding receipts" };
    return {
      status: now - oldest >= 10 * minute ? "warn" : "ok",
      detail: `Oldest outstanding receipt ${ago(now - oldest)} old`,
    };
  }
  private worker(now: number): Check {
    const { loop, createdAt } = this.deps.worker;
    const last = loop.lastSuccessAt;
    if (last !== undefined && now - last < 2 * minute)
      return { status: "ok", detail: `Last successful pass ${ago(now - last)} ago` };
    if (last === undefined && now - createdAt < 2 * minute)
      return { status: "ok", detail: "Starting" };
    const error = loop.lastError ? `: ${loop.lastError}` : "";
    return {
      status: "fail",
      detail: `No successful pass ${last === undefined ? "since start" : `for ${ago(now - last)}`}${error}`,
    };
  }
  private push(name: string, configured: unknown, channel: FailureTracker, now: number): Check {
    if (!configured) return { status: "unconfigured", detail: `${name} is not configured` };
    const { lastSuccessAt, lastFailureAt, lastError } = channel;
    if (
      lastFailureAt !== undefined &&
      lastFailureAt > (lastSuccessAt ?? 0) &&
      now - lastFailureAt < 24 * hour
    )
      return {
        status: "warn",
        detail: `Last delivery failed ${ago(now - lastFailureAt)} ago: ${lastError}`,
      };
    return {
      status: "ok",
      detail:
        lastSuccessAt === undefined
          ? "No deliveries since start"
          : `Last delivery ${ago(now - lastSuccessAt)} ago`,
    };
  }
  /** Only daily copies count, so frequent deploy copies cannot hide a dead timer. */
  private async backup(now: number): Promise<Check> {
    const directory = this.deps.config.backupDirectory;
    if (!directory) return { status: "unconfigured", detail: "APP_BACKUP_DIR is not set" };
    let newest = 0;
    const scan = async (folder: string) => {
      for (const file of (await readdir(folder)).filter((name) => isCompletedBackupName(name))) {
        const info = await stat(join(folder, file)).catch(() => undefined);
        if (info && info.isFile() && info.size > 0) newest = Math.max(newest, info.mtimeMs);
      }
    };
    try {
      // The top folder holds what earlier releases of the backup tool wrote.
      await scan(directory);
      await scan(join(directory, "daily")).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    } catch (error) {
      return { status: "warn", detail: `Cannot read the backup directory: ${errorCode(error)}` };
    }
    if (!newest) return { status: "warn", detail: "No completed daily backups" };
    return {
      status: now - newest < 36 * hour ? "ok" : "warn",
      detail: `Newest daily backup is ${ago(now - newest)} old`,
    };
  }
  private async offhostBackup(now: number): Promise<Check> {
    const { offhostDestination, backupDirectory } = this.deps.config;
    if (!offhostDestination)
      return { status: "unconfigured", detail: "OFFHOST_BACKUP_DESTINATION is not set" };
    if (!backupDirectory) return { status: "warn", detail: "APP_BACKUP_DIR is not set" };
    let recorded: string;
    try {
      recorded = await readFile(join(backupDirectory, "offhost-status.json"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { status: "warn", detail: "No off-host backup has completed" };
    }
    const { lastSuccessAt, skippedFiles } = JSON.parse(recorded) as {
      lastSuccessAt: string;
      skippedFiles: number;
    };
    const age = now - Date.parse(lastSuccessAt);
    const detail = `Newest off-host backup is ${ago(age)} old`;
    if (skippedFiles)
      return {
        status: "warn",
        detail: `${detail} and left out ${skippedFiles} unreadable file(s)`,
      };
    return { status: age < 36 * hour ? "ok" : "warn", detail };
  }
  /** Measures free disk space on the app data directory's filesystem. */
  private async disk(): Promise<Check> {
    const { config, statfs: measure = statfs } = this.deps;
    const floor = defaultMinimumFreeBytes;
    let path = config.database === ":memory:" ? process.cwd() : dirname(resolve(config.database));
    let free: number;
    for (;;) {
      try {
        const { bavail, bsize } = await measure(path);
        free = bavail * bsize;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && dirname(path) !== path) {
          path = dirname(path);
          continue;
        }
        return {
          status: "warn",
          detail: `Cannot measure free space at ${path}: ${errorCode(error)}`,
        };
      }
    }
    return {
      status: free < floor ? "warn" : "ok",
      detail: `${gb(free)} free at ${path}; minimum ${gb(floor)}`,
    };
  }
  private async metadataFloor(now: number): Promise<Check> {
    const probe = this.deps.metadataProbe;
    if (!probe) return { status: "unconfigured", detail: "Checked only in production" };
    const cached = this.metadataChecked;
    if (cached && now >= cached.at && now - cached.at < metadataCacheMs) return cached.check;
    const attempts = await probe();
    const describe = (attempt: MetadataAttempt) =>
      `${attempt.target} port ${metadataService.port} ${attempt.outcome} in ${attempt.ms} ms`;
    const connected = attempts.filter((attempt) => metadataVerdict(attempt) === "connected");
    const unproven = attempts.filter((attempt) => {
      const verdict = metadataVerdict(attempt);
      return verdict === "inconclusive" || (verdict === "no-route" && attempt.family === 4);
    });
    const check: Check = connected.length
      ? {
          status: "fail",
          detail: `Connected: ${connected.map(describe).join("; ")}. Install the host's metadata egress floor; see docs/Hosting.md`,
        }
      : unproven.length
        ? {
            status: "fail",
            detail: `Could not confirm the floor refuses metadata: ${unproven.map(describe).join("; ")}`,
          }
        : {
            status: "ok",
            detail: `Blocked: ${attempts.map((attempt) => `${attempt.target} ${attempt.outcome}`).join("; ")}`,
          };
    this.metadataChecked = { at: now, check };
    return check;
  }
  private async isolation(now: number): Promise<Check> {
    const last = this.isolationChecked;
    if (
      last &&
      now - last.at < (last.check.status === "fail" ? isolationRetryMs : isolationCacheMs)
    )
      return last.check;
    const { config, store, isolationProbe = probeAccount } = this.deps;
    const check = await checkIsolation(config, store, isolationProbe);
    this.isolationChecked = { at: now, check };
    return check;
  }
  private async terminal(): Promise<Check> {
    if (!this.deps.config.computerTerminal || !this.deps.terminal)
      return { status: "unconfigured", detail: "COMPUTER_TERMINAL_ENABLED is not enabled" };
    if (await this.deps.terminal.isAvailable())
      return { status: "ok", detail: "Supervisor reachable" };
    return {
      status: "warn",
      detail:
        (await this.deps.terminal.getReason()) ??
        "The system terminal service is not running on this host.",
    };
  }
  /** Never fails readiness: a browser that cannot start is not an app that cannot serve. */
  private async browserSandbox(now: number): Promise<Check> {
    const desktop = this.deps.config.computerDesktop;
    if (!desktop)
      return { status: "unconfigured", detail: "COMPUTER_DESKTOP_ENABLED is not enabled" };
    if (!desktop.chromeSandbox)
      return {
        status: "warn",
        detail:
          "Degraded: COMPUTER_CHROME_SANDBOX=false runs the shared browser without its sandbox",
      };
    const probe = this.deps.sandboxProbe;
    if (!probe) return { status: "unconfigured", detail: "Checked only in production" };
    const binary = findChromeBinary(desktop.chromeBin);
    if (!binary) return { status: "warn", detail: "No Chrome or Chromium binary was found" };
    const cached = this.sandboxChecked;
    if (cached && now >= cached.at && now - cached.at < sandboxCacheMs) return cached.check;
    const result = await probe(binary);
    const check: Check =
      result.state === "works"
        ? { status: "ok", detail: "Chrome starts with its sandbox" }
        : result.state === "blocked"
          ? {
              status: "fail",
              detail: `The shared browser is off. Run: sudo node .agents/tools/chrome-sandbox-profile.mjs install --binary ${binary} (docs/Hosting.md). ${result.detail}`,
            }
          : { status: "warn", detail: result.detail };
    this.sandboxChecked = { at: now, check };
    return check;
  }
  // Problems that last 10 minutes notify administrators once, and again when they clear.
  private track(checks: Record<Name, Check>, now: number) {
    const log = this.deps.log ?? quietLog;
    for (const name of Object.keys(checks) as Name[]) {
      const { status, detail } = checks[name];
      const incident = this.incidents.get(name);
      // Sharing one account is the household's standing choice: readiness shows it, but it is no
      // incident to log or push. Accounts that stop working fail, and do alert.
      const standing = name === "isolation" && status === "warn";
      if (standing || (status !== "warn" && status !== "fail")) {
        if (!incident) continue;
        this.incidents.delete(name);
        log.info({ check: name, since: incident.since }, "Readiness check recovered");
        if (incident.alerted)
          this.notify(
            `health:${name}:${incident.since}:recovered`,
            "WildBots recovered",
            `${labels[name]} is working again.`,
          );
      } else if (!incident) {
        this.incidents.set(name, { since: now, alerted: false });
        log.warn({ check: name, status, detail }, "Readiness check degraded");
      } else if (!incident.alerted && now - incident.since >= 10 * minute) {
        incident.alerted = true;
        log.error(
          { check: name, status, detail, since: incident.since },
          "Readiness check degraded for 10 minutes; alerting administrators",
        );
        this.notify(
          `health:${name}:${incident.since}`,
          "WildBots needs attention",
          `${labels[name]} needs attention. ${detail}`,
        );
      }
    }
  }
  private notify(eventId: string, title: string, body: string) {
    const { store, config, log = quietLog } = this.deps;
    const admins = new Set([
      ...(config.integrationAdmins ?? []),
      ...(config.computerTerminalAdmins ?? []),
    ]);
    try {
      const recipients = store.accounts
        .users()
        .filter((user) => admins.has(user.email.toLowerCase()) && allowedIdentity(config, user));
      if (!recipients.length)
        log.warn({ eventId }, "No signed-in administrator can receive health alerts");
      // kind "failed" skips digest batching.
      for (const user of recipients)
        store.notifications.queueNotification(eventId, user.id, {
          title,
          body: body.slice(0, 300),
          url: "/",
          tag: eventId,
          kind: "failed",
        });
    } catch (error) {
      log.error({ eventId, error: reason(error) }, "Could not queue a health alert");
    }
  }
}

// Proxied callers (Caddy adds X-Forwarded-For) see only the verdict; operators on the host see why.
const directLoopback = (req: FastifyRequest) =>
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
  !Object.keys(req.headers).some(
    (name) => name === "forwarded" || name.startsWith("x-forwarded-") || name === "x-real-ip",
  );

export function installHealthRoutes(
  app: FastifyInstance,
  monitor: HealthMonitor,
  eventLoop?: EventLoopMonitor,
) {
  app.get("/api/health/ready", async (req, reply) => {
    const { ok, checks } = await monitor.evaluate();
    reply.code(ok ? 200 : 503);
    return directLoopback(req)
      ? { ok, checks, eventLoopP99Ms: eventLoop?.lastP99Ms ?? null }
      : { ok };
  });
}
