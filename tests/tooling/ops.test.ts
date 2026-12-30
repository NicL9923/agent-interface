import { capabilitiesFixture } from "../helpers/runtime-fixtures.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { createServer, Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as webpush from "web-push";
import { createApp } from "../../src/server/app.js";
import { Store } from "../../src/server/store.js";
import type { EventLoopHistogram } from "../../src/server/request-log.js";
import type { Terminals } from "../../src/server/computer.js";
import { loadConfig, type Config } from "../../src/server/config.js";
import { etagMatches } from "../../src/server/etag.js";
import {
  attemptConnect,
  defaultMetadataProbe,
  metadataTargets,
  metadataVerdict,
  probeMetadata,
  type MetadataAttempt,
  type MetadataProbe,
  type StatFs,
} from "../../src/server/health.js";
import { FailureTracker } from "../../src/server/logging.js";
import type { Runtime, RuntimeStatus } from "../../src/shared/types.js";
import { fakeRuntime, localLogin } from "../helpers/server.js";

const minute = 60_000,
  hour = 60 * minute;
const origin = "http://127.0.0.1:3000";
const apps: Awaited<ReturnType<typeof createApp>>["app"][] = [];
const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const temporary = () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-ops-"));
  directories.push(directory);
  return directory;
};
function runtime(overrides: Partial<Runtime> = {}) {
  let status: RuntimeStatus = { connected: true };
  const value = fakeRuntime({
    status: async () => status,
    capabilities: async () =>
      capabilitiesFixture({
        durableEvents: { supported: false },
        idempotency: { supported: false },
        generatedFiles: { supported: true },
      }),
    listBots: async () => [
      { id: "shared", name: "Shared", model: "test", shared: true, activity: "idle" },
    ],
    download: async () => ({
      body: new Blob(["hello"]).stream(),
      name: "note.txt",
      mime: "text/plain",
    }),
    close: async () => {},
    ...overrides,
  });
  return {
    value,
    set status(next: RuntimeStatus) {
      status = next;
    },
  };
}
const GiB = 1024 ** 3;
// Real paths, chosen free space: a missing path still fails the way the real filesystem does.
const freeSpace =
  (bytes: () => number, measured: string[] = []): StatFs =>
  async (path) => {
    await statfs(path);
    measured.push(path);
    return { bavail: bytes(), bsize: 1 };
  };
async function setup(
  env: Record<string, string> = {},
  options: {
    runtime?: Runtime;
    lines?: string[];
    metadataProbe?: MetadataProbe;
    statfs?: StatFs;
    terminals?: Terminals;
    eventLoopHistogram?: EventLoopHistogram;
  } = {},
) {
  const config = loadConfig({ LOCAL_DEV_AUTH: "true", APP_DATABASE: ":memory:", ...env });
  const result = await createApp(config, options.runtime ?? runtime().value, {
    background: false,
    ...(options.lines
      ? {
          logStream: {
            write: (line: string) => {
              options.lines!.push(line);
            },
          },
        }
      : {}),
    ...(options.metadataProbe !== undefined ? { metadataProbe: options.metadataProbe } : {}),
    statfs: options.statfs ?? freeSpace(() => 100 * GiB),
    ...(options.terminals !== undefined ? { terminals: options.terminals } : {}),
    ...(options.eventLoopHistogram !== undefined
      ? { eventLoopHistogram: options.eventLoopHistogram }
      : {}),
  });
  apps.push(result.app);
  return result;
}
const login = (app: Awaited<ReturnType<typeof createApp>>["app"]) => localLogin(app, origin);

describe("health", () => {
  it("keeps the liveness response unchanged", async () => {
    const { app } = await setup(
      {},
      { runtime: runtime({ status: async () => ({ connected: false }) }).value },
    );
    const response = await app.inject("/api/health");
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('{"ok":true}');
  });

  it("reports detail only to direct loopback callers", async () => {
    const { app } = await setup();
    const direct = await app.inject("/api/health/ready");
    expect(direct.statusCode).toBe(200);
    expect(direct.json()).toEqual({
      ok: true,
      checks: {
        database: { status: "ok", detail: "Responding" },
        worker: { status: "ok", detail: "Starting" },
        scheduler: { status: "unconfigured", detail: "Not running" },
        discovery: { status: "unconfigured", detail: "Not running" },
        receipts: { status: "ok", detail: "No outstanding receipts" },
        apns: { status: "unconfigured", detail: "APNs is not configured" },
        webPush: { status: "unconfigured", detail: "Web Push is not configured" },
        backup: { status: "unconfigured", detail: "APP_BACKUP_DIR is not set" },
        offhostBackup: { status: "unconfigured", detail: "OFFHOST_BACKUP_DESTINATION is not set" },
        disk: {
          status: "ok",
          detail: `100 GB free at ${process.cwd()}; minimum 5 GB`,
        },
        metadataFloor: { status: "unconfigured", detail: "Checked only in production" },
        isolation: {
          status: "ok",
          detail: "Separate accounts are not needed for one household member",
        },
        terminal: {
          status: "unconfigured",
          detail: "COMPUTER_TERMINAL_ENABLED is not enabled",
        },
        browserSandbox: {
          status: "unconfigured",
          detail: "COMPUTER_DESKTOP_ENABLED is not enabled",
        },
      },
      eventLoopP99Ms: null,
    });
    for (const headers of [
      { "x-forwarded-for": "203.0.113.9" },
      { "x-forwarded-proto": "https" },
      { "x-forwarded-host": "wildbots.example.test" },
      { forwarded: "for=203.0.113.9" },
      { "x-real-ip": "203.0.113.9" },
    ])
      expect((await app.inject({ url: "/api/health/ready", headers })).body).toBe('{"ok":true}');
    expect(
      (await app.inject({ url: "/api/health/ready", remoteAddress: "203.0.113.9" })).body,
    ).toBe('{"ok":true}');
  });

  it("shows the event loop's last p99 to direct loopback callers only", async () => {
    // Node's histogram is the edge of the clock: this one holds a window whose p99 was 80 ms.
    const eventLoopHistogram: EventLoopHistogram = {
      enable: () => true,
      disable: () => true,
      reset: () => {},
      percentile: () => 80e6,
      max: 90e6,
      count: 1,
    };
    const { app, eventLoop } = await setup({}, { eventLoopHistogram });
    eventLoop.sample();
    const direct = (await app.inject("/api/health/ready")).json();
    expect(direct.eventLoopP99Ms).toBe(80);
    for (const request of [
      { headers: { "x-forwarded-for": "203.0.113.9" } },
      { remoteAddress: "203.0.113.9" },
    ])
      expect((await app.inject({ url: "/api/health/ready", ...request })).body).toBe('{"ok":true}');
  });

  it("warns independently about stalled work while delivery stays healthy", async () => {
    const now = Date.now();
    let poll = now - 3 * minute;
    const { store, worker, health } = await setup(
      {},
      { runtime: runtime({ schedulerLastSuccessfulPollAt: () => poll }).value },
    );
    worker.discoveryEnabled = true;
    worker.discovery.success(poll);
    store.accounts.user({ id: "one", name: "One", email: "one@example.test" });
    store.submissions.intent({
      requestId: "late",
      botId: "bot",
      senderId: "one",
      text: "hi",
      attachments: [],
    });
    worker.loop.success(now + 11 * minute);
    expect(await health.evaluate(now + 11 * minute)).toMatchObject({
      ok: true,
      checks: {
        scheduler: { status: "warn" },
        discovery: { status: "warn" },
        receipts: { status: "warn" },
        worker: { status: "ok" },
      },
    });
    poll = now + 12 * minute;
    worker.discovery.success(poll);
    store.submissions.receipt({ requestId: "late", status: "accepted", runId: "run" });
    expect((await health.evaluate(poll)).checks).toMatchObject({
      scheduler: { status: "ok" },
      discovery: { status: "ok" },
      receipts: { status: "ok" },
    });
  });

  it("ignores uncertain submissions older than 24 hours so orphaned rows cannot degrade health forever", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.parse("2026-12-29T18:00:00Z");
    vi.setSystemTime(now);
    const { store, worker, health } = await setup({
      HOUSEHOLD_EMAILS: "one@example.test",
      INTEGRATION_ADMINS: "one@example.test",
    });
    store.accounts.user({ id: "one", name: "One", email: "one@example.test" });
    const insertAt = (requestId: string, createdAt: number) => {
      store.submissions.intent({
        requestId,
        botId: "bot",
        senderId: "one",
        text: "hi",
        attachments: [],
      });
      store.db
        .prepare("UPDATE submissions SET created_at=? WHERE request_id=?")
        .run(createdAt, requestId);
    };
    insertAt("ancient", now - 200 * 24 * hour);
    insertAt("boundary", now - 24 * hour);
    worker.loop.success(now);
    expect((await health.evaluate(now)).checks.receipts).toEqual({
      status: "ok",
      detail: "No outstanding receipts",
    });
    worker.loop.success(now + 10 * minute);
    expect((await health.evaluate(now + 10 * minute)).checks.receipts).toEqual({
      status: "ok",
      detail: "No outstanding receipts",
    });
    expect(
      store.db.prepare("SELECT 1 FROM outbox WHERE event_id LIKE 'health:receipts:%'").all(),
    ).toEqual([]);

    // A recent stall inside 24 hours still warns and reports its own age, not the ancient row's.
    insertAt("recent", now + 10 * minute - 15 * minute);
    expect((await health.evaluate(now + 10 * minute)).checks.receipts).toEqual({
      status: "warn",
      detail: "Oldest outstanding receipt 15 min old",
    });
    store.submissions.receipt({ requestId: "recent", status: "accepted", runId: "run-1" });

    // Exactly inside the 24-hour window still warns.
    insertAt("edge", now + 10 * minute - 24 * hour + 1);
    expect((await health.evaluate(now + 10 * minute)).checks.receipts).toEqual({
      status: "warn",
      detail: "Oldest outstanding receipt 24 h old",
    });
  });
  it("fails readiness when the worker stalls or the database stops responding", async () => {
    const { app, worker, store } = await setup();
    worker.loop.success(Date.now() - 3 * minute);
    worker.loop.failure(new Error("database is locked"));
    let response = await app.inject("/api/health/ready");
    expect(response.statusCode).toBe(503);
    expect(response.json().checks.worker).toEqual({
      status: "fail",
      detail: "No successful pass for 3 min: database is locked",
    });
    expect(
      (
        await app.inject({
          url: "/api/health/ready",
          headers: { "x-forwarded-for": "203.0.113.9" },
        })
      ).body,
    ).toBe('{"ok":false}');
    worker.loop.success();
    vi.spyOn(store.db, "prepare").mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    response = await app.inject("/api/health/ready");
    expect(response.statusCode).toBe(503);
    expect(response.json().checks.database).toEqual({ status: "fail", detail: "disk I/O error" });
  });

  it("reports APNs and Web Push apart, so one working cannot hide the other's outage", async () => {
    const keys = webpush.generateVAPIDKeys();
    const apnsKey = join(temporary(), "apns.p8");
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    writeFileSync(apnsKey, privateKey.export({ type: "pkcs8", format: "pem" }));
    const { app, worker } = await setup({
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: keys.privateKey,
      VAPID_SUBJECT: "mailto:one@example.test",
      APNS_TEAM_ID: "ABCDE12345",
      APNS_KEY_ID: "ABCDE12345",
      APNS_TOPIC: "com.example.wildbots",
      APNS_PRIVATE_KEY_FILE: apnsKey,
      APNS_ENVIRONMENT: "sandbox",
    });
    const checks = async () => (await app.inject("/api/health/ready")).json().checks;
    const quiet = { status: "ok", detail: "No deliveries since start" };
    expect(await checks()).toMatchObject({ apns: quiet, webPush: quiet });
    worker.apns.failure("APNs 403: InvalidProviderToken", Date.now() - 2 * minute);
    worker.webPush.success();
    const response = await app.inject("/api/health/ready");
    expect(response.statusCode).toBe(200);
    expect(response.json().checks.apns).toEqual({
      status: "warn",
      detail: "Last delivery failed 2 min ago: APNs 403: InvalidProviderToken",
    });
    expect(response.json().checks.webPush.status).toBe("ok");
    worker.apns.success();
    expect((await checks()).apns.status).toBe("ok");
  });

  it("warns and alerts administrators when the system terminal supervisor is down, without failing readiness", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let available = false;
    const unexpected = (method: string) => () => {
      throw new Error(`Unexpected terminal call: ${method}`);
    };
    const { app, store, worker, health } = await setup(
      {
        COMPUTER_TERMINAL_ENABLED: "true",
        COMPUTER_STATE_DIR: "/private/terminal",
        COMPUTER_TERMINAL_CWD: "/private/workspace",
        COMPUTER_TERMINAL_RUNTIME: "/usr/local/bin/bun",
        HOUSEHOLD_EMAILS: "one@example.test",
        COMPUTER_TERMINAL_ADMINS: "one@example.test",
      },
      {
        terminals: {
          target: "test@host",
          isAvailable: async () => available,
          getReason: async () =>
            available ? undefined : "The system terminal service is not running on this host.",
          sessionId: unexpected("sessionId"),
          sessions: unexpected("sessions"),
          attach: unexpected("attach"),
          end: unexpected("end"),
          endSession: unexpected("endSession"),
          close: () => {},
        },
      },
    );
    store.accounts.user({ id: "one", name: "One", email: "one@example.test" });

    const start = Date.now();
    const down = await app.inject("/api/health/ready");
    expect(down.statusCode).toBe(200);
    expect(down.json().checks.terminal).toEqual({
      status: "warn",
      detail: "The system terminal service is not running on this host.",
    });

    const at = async (offset: number) => {
      vi.setSystemTime(start + offset);
      worker.loop.success(start + offset);
      await health.evaluate(start + offset);
    };
    await at(9 * minute);
    expect(
      store.db.prepare("SELECT 1 FROM outbox WHERE event_id LIKE 'health:terminal:%'").all(),
    ).toEqual([]);
    await at(10 * minute);
    available = true;
    await at(11 * minute);
    const up = await app.inject("/api/health/ready");
    expect(up.statusCode).toBe(200);
    expect(up.json().checks.terminal).toEqual({
      status: "ok",
      detail: "Supervisor reachable",
    });
    const alerts = store.db
      .prepare(
        "SELECT event_id,user_id,payload FROM outbox WHERE event_id LIKE 'health:terminal:%' ORDER BY rowid",
      )
      .all() as { event_id: string; user_id: string; payload: string }[];
    expect(alerts.map((row) => [row.event_id, row.user_id])).toEqual([
      [`health:terminal:${start}`, "one"],
      [`health:terminal:${start}:recovered`, "one"],
    ]);
    expect(JSON.parse(alerts[0]!.payload).body).toBe(
      "The system terminal needs attention. The system terminal service is not running on this host.",
    );
    expect(JSON.parse(alerts[1]!.payload).body).toBe("The system terminal is working again.");
  });

  it("checks only completed backups written by the backup tool", async () => {
    const directory = temporary(),
      backups = join(directory, "backups");
    const source = join(directory, "app.sqlite");
    new Store(source).close();
    const { app } = await setup({ APP_BACKUP_DIR: backups });
    const backup = async () => (await app.inject("/api/health/ready")).json().checks.backup;
    expect((await backup()).status).toBe("warn");
    const leftover =
      "agent-interface-2026-01-01T00-00-00.000Z-12345678-1234-1234-1234-123456789abc.sqlite.partial";
    const tool = (set = "") =>
      execFileSync(process.execPath, [".agents/tools/backup-app.mjs", source, backups], {
        env: { ...process.env, WILDBOTS_BACKUP_SET: set },
      });
    const daily = join(backups, "daily");
    // A deploy's copy says nothing about whether the daily timer is alive.
    tool("predeploy");
    expect(await backup()).toEqual({ status: "warn", detail: "No completed daily backups" });
    tool();
    expect(await backup()).toEqual({
      status: "ok",
      detail: expect.stringMatching(/^Newest daily backup is \d+ s old$/),
    });
    const [completed] = readdirSync(daily);
    // A stale partial from an older run never counts and is cleaned up by the next run.
    const stale = new Date(Date.now() - 2 * hour);
    for (const suffix of ["", "-shm", "-wal"]) {
      writeFileSync(join(daily, leftover + suffix), "");
      utimesSync(join(daily, leftover + suffix), stale, stale);
    }
    const old = new Date(Date.now() - 37 * hour);
    utimesSync(join(daily, completed!), old, old);
    expect(await backup()).toEqual({ status: "warn", detail: "Newest daily backup is 37 h old" });
    expect((await app.inject("/api/health/ready")).statusCode).toBe(200);
    // An empty file never counts; a nonempty uncompressed copy from the previous release still does.
    const legacy = leftover.replace(".partial", "");
    writeFileSync(join(backups, legacy), "");
    expect((await backup()).status).toBe("warn");
    writeFileSync(join(backups, legacy), "x");
    expect((await backup()).status).toBe("ok");
    utimesSync(join(backups, legacy), old, old);
    tool();
    expect(readdirSync(daily).filter((file) => file.includes(".partial"))).toEqual([]);
    expect((await backup()).status).toBe("ok");
  });

  it("warns when the off-host backup is missing, old or incomplete, only when configured", async () => {
    const backups = temporary();
    const { app } = await setup({
      APP_BACKUP_DIR: backups,
      OFFHOST_BACKUP_DESTINATION: "home-nas:backups",
    });
    const offhost = async () => (await app.inject("/api/health/ready")).json().checks.offhostBackup;
    expect(await offhost()).toEqual({
      status: "warn",
      detail: "No off-host backup has completed",
    });
    const record = (age: number, skippedFiles = 0) =>
      writeFileSync(
        join(backups, "offhost-status.json"),
        JSON.stringify({
          lastSuccessAt: new Date(Date.now() - age).toISOString(),
          skippedFiles,
        }),
      );
    record(2 * hour);
    expect(await offhost()).toEqual({
      status: "ok",
      detail: "Newest off-host backup is 2 h old",
    });
    record(37 * hour);
    expect(await offhost()).toEqual({
      status: "warn",
      detail: "Newest off-host backup is 37 h old",
    });
    record(2 * hour, 3);
    expect(await offhost()).toEqual({
      status: "warn",
      detail: "Newest off-host backup is 2 h old and left out 3 unreadable file(s)",
    });
    writeFileSync(join(backups, "offhost-status.json"), "{");
    expect((await offhost()).status).toBe("fail");
    expect((await app.inject("/api/health/ready")).statusCode).toBe(200);
  });

  describe("free disk space", () => {
    it("warns below the minimum floor on the database filesystem, and alerts administrators", async () => {
      const directory = temporary();
      const dataDir = join(directory, "data");
      let free = 5 * GiB - 1;
      const measured: string[] = [];
      const { app, store, worker, health } = await setup(
        {
          APP_DATABASE: join(dataDir, "app.sqlite"),
          HOUSEHOLD_EMAILS: "one@example.test",
          INTEGRATION_ADMINS: "one@example.test",
        },
        {
          statfs: freeSpace(() => free, measured),
        },
      );
      store.accounts.user({ id: "one", name: "One", email: "one@example.test" });
      const ready = async () => {
        worker.loop.success();
        const response = await app.inject("/api/health/ready");
        return [response.statusCode, response.json().checks.disk] as const;
      };
      expect(await ready()).toEqual([
        200,
        { status: "warn", detail: `5 GB free at ${dataDir}; minimum 5 GB` },
      ]);
      expect(measured).toEqual([dataDir]);
      free = 5 * GiB;
      expect((await ready())[1].status).toBe("ok");
      free = 12.5 * GiB;
      expect(await ready()).toEqual([
        200,
        {
          status: "ok",
          detail: `12.5 GB free at ${dataDir}; minimum 5 GB`,
        },
      ]);

      // Low disk reaches the same administrators as push and backup problems.
      free = 2.5 * GiB;
      const start = Date.now();
      const at = async (offset: number) => {
        worker.loop.success(start + offset);
        await health.evaluate(start + offset);
      };
      await at(0);
      await at(10 * minute);
      const alerts = store.db
        .prepare("SELECT event_id,user_id,payload FROM outbox WHERE event_id LIKE 'health:%'")
        .all() as { event_id: string; user_id: string; payload: string }[];
      expect(alerts.map((row) => [row.event_id, row.user_id])).toEqual([
        [`health:disk:${start}`, "one"],
      ]);
      expect(JSON.parse(alerts[0]!.payload).body).toBe(
        `Free disk space needs attention. 2.5 GB free at ${dataDir}; minimum 5 GB`,
      );
    });

    it("warns when it cannot measure free space, without failing readiness", async () => {
      const { app } = await setup(
        {},
        {
          statfs: async () => {
            throw Object.assign(new Error("I/O error"), { code: "EIO" });
          },
        },
      );
      const response = await app.inject("/api/health/ready");
      expect(response.statusCode).toBe(200);
      expect(response.json().checks.disk).toEqual({
        status: "warn",
        detail: `Cannot measure free space at ${process.cwd()}: EIO`,
      });
    });
  });

  it("is ready only while every metadata attempt is explicitly refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const v4 = (outcome: string, ms = 2): MetadataAttempt => ({
      target: "169.254.169.254",
      family: 4,
      outcome,
      ms,
    });
    const v6 = (outcome: string, ms = 1): MetadataAttempt => ({
      target: "fe80::a9fe:a9fe%ens3",
      family: 6,
      outcome,
      ms,
    });
    let attempts: MetadataAttempt[] = [v4("connected")];
    const probe = vi.fn<MetadataProbe>(async () => attempts);
    const { app, worker } = await setup({}, { metadataProbe: probe });
    const ready = async () => {
      vi.setSystemTime(Date.now() + minute);
      worker.loop.success();
      const response = await app.inject("/api/health/ready");
      return [response.statusCode, response.json().checks.metadataFloor] as const;
    };
    let response = await app.inject("/api/health/ready");
    expect(response.statusCode).toBe(503);
    expect(response.json().checks.metadataFloor).toEqual({
      status: "fail",
      detail:
        "Connected: 169.254.169.254 port 80 connected in 2 ms. Install the host's metadata egress floor; see docs/Hosting.md",
    });
    // Requests between readiness ticks reuse the last probe.
    attempts = [v4("ECONNREFUSED"), v6("ECONNREFUSED")];
    expect((await app.inject("/api/health/ready")).statusCode).toBe(503);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await ready()).toEqual([
      200,
      {
        status: "ok",
        detail: "Blocked: 169.254.169.254 ECONNREFUSED; fe80::a9fe:a9fe%ens3 ECONNREFUSED",
      },
    ]);
    // A link-local interface with no route sends nothing; IPv4 without a route proves nothing.
    attempts = [v4("ECONNREFUSED"), v6("ENETUNREACH")];
    expect((await ready())[0]).toBe(200);
    // Silence, a slow ICMP error, a full file table or a missing route are not proof of the floor.
    for (const unproven of [
      [v4("timeout", 1500)],
      [v4("EHOSTUNREACH", 3000)],
      [v4("EMFILE", 0)],
      [v4("ENETUNREACH")],
      [v4("ECONNREFUSED"), v6("timeout", 1500)],
    ]) {
      attempts = unproven;
      const [status, check] = await ready();
      expect(status).toBe(503);
      expect(check.status).toBe("fail");
      expect(check.detail).toMatch(/^Could not confirm the floor refuses metadata: /);
    }
    attempts = [v4("ECONNREFUSED"), v6("connected")];
    expect((await ready())[1].detail).toMatch(/^Connected: fe80::a9fe:a9fe%ens3 port 80 connected/);
  });

  it("probes metadata with bounded TCP connects on IPv4 and each link-local interface", async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      expect((await attemptConnect("127.0.0.1", port)).outcome).toBe("connected");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    const refused = await attemptConnect("127.0.0.1", port);
    expect(refused.outcome).toBe("ECONNREFUSED");
    expect(metadataVerdict(refused)).toBe("refused");
    // A socket that never connects stands in for a SYN nobody answers.
    // Its timer and clock are virtual, so the 50 ms limit is exact on any machine; the default would give up at 1,500.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const attempt = attemptConnect("127.0.0.1", port, { timeoutMs: 50, open: () => new Socket() });
    await vi.advanceTimersByTimeAsync(1500);
    const silent = await attempt;
    vi.useRealTimers();
    expect(silent).toEqual({ outcome: "timeout", ms: 50 });
    expect(metadataVerdict(silent)).toBe("inconclusive");
    const exhausted = await attemptConnect("127.0.0.1", port, {
      open: () => {
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      },
    });
    expect([exhausted.outcome, metadataVerdict(exhausted)]).toEqual(["EMFILE", "inconclusive"]);
    const address = (name: string, family: "IPv4" | "IPv6", internal = false) =>
      ({ address: name, family, internal, netmask: "", mac: "", cidr: null, scopeid: 2 }) as never;
    expect(
      metadataTargets({
        lo: [address("::1", "IPv6", true)],
        ens3: [address("10.0.0.5", "IPv4"), address("fe80::f816:3eff:fe00:1", "IPv6")],
        wg0: [address("10.8.0.1", "IPv4")],
      }),
    ).toEqual([
      { target: "169.254.169.254", family: 4 },
      { target: "fe80::a9fe:a9fe%ens3", family: 6 },
    ]);
    // Only production runs on the host that has the floor; tests and development never probe a real address.
    expect(defaultMetadataProbe({ production: true } as Config)).toBe(probeMetadata);
    expect(defaultMetadataProbe({ production: false } as Config)).toBeUndefined();
  });

  it("alerts administrators once after ten minutes and again on recovery", async () => {
    let free = 2 * GiB;
    const lines: string[] = [];
    const { store, worker, health } = await setup(
      {
        HOUSEHOLD_EMAILS: "one@example.test,two@example.test",
        INTEGRATION_ADMINS: "one@example.test",
        LOG_LEVEL: "info",
      },
      { lines, statfs: freeSpace(() => free) },
    );
    for (const id of ["one", "two"])
      store.accounts.user({ id, name: id, email: `${id}@example.test` });
    const alerts = () =>
      store.db
        .prepare(
          "SELECT event_id,user_id,payload FROM outbox WHERE event_id LIKE 'health:%' ORDER BY rowid",
        )
        .all() as { event_id: string; user_id: string; payload: string }[];
    const start = Date.now();
    const at = async (offset: number) => {
      worker.loop.success(start + offset);
      await health.evaluate(start + offset);
    };
    await at(0);
    await at(9 * minute);
    expect(alerts()).toEqual([]);
    await at(10 * minute);
    await at(11 * minute);
    expect(alerts().map((row) => [row.event_id, row.user_id])).toEqual([
      [`health:disk:${start}`, "one"],
    ]);
    expect(JSON.parse(alerts()[0]!.payload)).toMatchObject({
      title: "WildBots needs attention",
      url: "/",
      kind: "failed",
      body: expect.stringMatching(/^Free disk space needs attention\. 2 GB free/),
    });
    free = 100 * GiB;
    await at(12 * minute);
    await at(13 * minute);
    expect(alerts().map((row) => row.event_id)).toEqual([
      `health:disk:${start}`,
      `health:disk:${start}:recovered`,
    ]);
    expect(JSON.parse(alerts()[1]!.payload)).toMatchObject({
      title: "WildBots recovered",
      body: "Free disk space is working again.",
      kind: "failed",
    });
    const messages = lines.map((line) => JSON.parse(line).msg);
    expect(messages.filter((message) => message.startsWith("Readiness check"))).toEqual([
      "Readiness check degraded",
      "Readiness check degraded for 10 minutes; alerting administrators",
      "Readiness check recovered",
    ]);
    // A later outage is a new incident with its own alert.
    free = 2 * GiB;
    await at(20 * minute);
    await at(30 * minute);
    expect(
      alerts()
        .map((row) => row.event_id)
        .at(-1),
    ).toBe(`health:disk:${start + 20 * minute}`);
  });
});

describe("logging", () => {
  it("logs a repeated server error once, then a count every ten minutes, without secrets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const lines: string[] = [];
    const failing = runtime({
      listBots: async () => {
        throw new Error("The runtime is offline");
      },
    });
    const { app } = await setup({ LOG_LEVEL: "info" }, { runtime: failing.value, lines });
    const headers = await login(app);
    for (let request = 0; request < 3; request++)
      expect(
        (await app.inject({ url: "/api/bots?ticket=secret-ticket", headers })).statusCode,
      ).toBe(502);
    expect((await app.inject({ url: "/api/bootstrap" })).statusCode).toBe(401);
    // The 401 is the request log's line; the 502s are the error handler's, and the request log adds none of its own.
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: 50,
        msg: "Request failed",
        route: "GET /api/bots",
        status: 502,
        error: expect.objectContaining({ type: "Error", message: "The runtime is offline" }),
      }),
      expect.objectContaining({
        level: 40,
        msg: "Request answered with an error status",
        route: "/api/bootstrap",
        status: 401,
      }),
    ]);
    vi.setSystemTime(Date.now() + 10 * minute);
    await app.inject({ url: "/api/bots", headers });
    expect(JSON.parse(lines[2]!)).toMatchObject({
      msg: "Request failure repeated",
      route: "GET /api/bots",
      repeats: 3,
    });
    expect(lines).toHaveLength(3);
    const output = lines.join("");
    for (const secret of ["secret-ticket", headers.cookie.split("=")[1], headers["x-csrf-token"]])
      expect(output).not.toContain(secret);
  });

  it("never logs extra properties or causes from upstream errors", async () => {
    const lines: string[] = [];
    const leaky = Object.assign(
      new Error("The runtime rejected the request", { cause: new Error("private cause text") }),
      { rpcCode: -32000, rpcMessage: "private request text" },
    );
    const failing = runtime({
      listBots: async () => {
        throw leaky;
      },
    });
    const { app } = await setup({ LOG_LEVEL: "info" }, { runtime: failing.value, lines });
    const headers = await login(app);
    expect((await app.inject({ url: "/api/bots", headers })).statusCode).toBe(502);
    expect(JSON.parse(lines[0]!).error).toMatchObject({
      type: "Error",
      message: "The runtime rejected the request",
    });
    for (const secret of ["private request text", "private cause text", "-32000"])
      expect(lines.join("")).not.toContain(secret);
  });

  it("logs a failing operation when it starts, every ten minutes while it lasts, and when it recovers", () => {
    const messages: string[] = [];
    const record = (...args: unknown[]) => {
      messages.push(String(args[1]));
    };
    const tracker = new FailureTracker(
      { info: record, warn: record, error: record },
      "WildBots event discovery",
    );
    tracker.failure(new Error("offline"), 0);
    tracker.failure(new Error("offline"), 9 * minute);
    tracker.failure(new Error("offline"), 10 * minute);
    tracker.failure(new Error("offline"), 15 * minute);
    tracker.success(16 * minute);
    tracker.success(17 * minute);
    expect(messages).toEqual([
      "WildBots event discovery failed",
      "WildBots event discovery is still failing",
      "WildBots event discovery recovered",
    ]);
    expect(tracker).toMatchObject({
      consecutiveFailures: 0,
      failingSince: undefined,
      lastError: "offline",
      lastSuccessAt: 17 * minute,
    });
  });

  it("stays silent unless a log level is configured", async () => {
    expect(loadConfig({}).logLevel).toBeUndefined();
    expect(() => loadConfig({ LOG_LEVEL: "verbose" })).toThrow("LOG_LEVEL");
  });
});

describe("ETags", () => {
  it("matches exact, weak/strong normalized, multi-tag, array, and wildcard headers", () => {
    const etag = 'W/"abc123"';
    expect(etagMatches('W/"abc123"', etag)).toBe(true);
    expect(etagMatches('"abc123"', etag)).toBe(true);
    expect(etagMatches('"other", "abc123", W/"third"', etag)).toBe(true);
    expect(etagMatches(['"other"', 'W/"abc123"'], etag)).toBe(true);
    expect(etagMatches("*", etag)).toBe(true);
    expect(etagMatches(' , "abc123" , ', etag)).toBe(true);
    expect(etagMatches('"different"', etag)).toBe(false);
    expect(etagMatches("", etag)).toBe(false);
    expect(etagMatches(undefined, etag)).toBe(false);
  });

  it("revalidates JSON reads with 304 and keeps them out of HTTP caches", async () => {
    const { app } = await setup();
    const headers = await login(app);
    const first = await app.inject({ url: "/api/bots/shared/draft", headers });
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]{22}"$/);
    const unchanged = await app.inject({
      url: "/api/bots/shared/draft",
      headers: { ...headers, "if-none-match": etag },
    });
    expect(unchanged.statusCode).toBe(304);
    expect(unchanged.body).toBe("");
    expect(unchanged.headers).toMatchObject({ etag, "cache-control": "no-store" });
    const saved = await app.inject({
      method: "PUT",
      url: "/api/bots/shared/draft",
      headers,
      payload: { text: "New draft", attachments: [] },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.headers.etag).toBeUndefined();
    const changed = await app.inject({
      url: "/api/bots/shared/draft",
      headers: { ...headers, "if-none-match": etag },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().text).toBe("New draft");
    expect(changed.headers.etag).not.toBe(etag);
  });

  it("skips files, errors and unauthenticated responses", async () => {
    const { app } = await setup();
    const headers = await login(app);
    const file = await app.inject({ url: "/api/files/note.txt", headers });
    expect(file.statusCode).toBe(200);
    expect(file.headers.etag).toBeUndefined();
    expect((await app.inject("/api/bootstrap")).headers.etag).toBeUndefined();
  });
});

it("batches widget actions beyond six chats and omits private turns and approvals", async () => {
  const originOfTurn = { kind: "agent", visibility: "activity", privateTo: ["local-two"] } as const;
  const { app, store } = await setup(
    {},
    {
      runtime: runtime({
        listBots: async () =>
          Array.from({ length: 8 }, (_, i) => ({
            id: "b" + i,
            shared: true,
            name: "Bot " + i,
            model: "test",
            activity: "working" as const,
          })),
        activeTurn: (botId) => ({
          runId: "run-" + botId,
          ...(botId === "b0" ? { origin: { ...originOfTurn, privateTo: ["local-two"] } } : {}),
        }),
      }).value,
    },
  );
  const headers = await login(app);
  const approval = {
    kind: "send_email" as const,
    title: "Send?",
    summary: "Detail stays out of the widget.",
  };
  for (let index = 0; index < 201; index++)
    store.confirmations.createPending({
      ...approval,
      now: index + 1,
      botId: "b0",
      origin: { ...originOfTurn, privateTo: ["local-two"] },
    });
  const request = store.confirmations.createPending({ ...approval, botId: "b7" });
  for (const url of ["/api/bootstrap?roster=lean&activity=1", "/api/confirmations?activity=1"]) {
    const res = await app.inject({ url, headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().widgetActivity).toEqual({
      activeRuns: Object.fromEntries(
        Array.from({ length: 7 }, (_, i) => ["b" + (i + 1), "run-b" + (i + 1)]),
      ),
      pendingApprovals: { b7: request.id },
      approvalTitles: { [request.id]: "Send?" },
    });
  }
  expect(
    (await app.inject({ url: "/api/bootstrap?roster=lean", headers })).json().widgetActivity,
  ).toBeUndefined();
});

it("honors the scheduled run cap and rejects invalid limits", () => {
  const value = (limit: string) =>
    loadConfig({
      LOCAL_DEV_AUTH: "true",
      WILDBOTS_WORKSPACE_ROOT: "/work",
      WILDBOTS_MAX_SCHEDULED_RUNS: limit,
    }).nativeHarness?.maxScheduledRuns;
  expect(value("")).toBeUndefined();
  expect(value("4")).toBe(4);
  for (const n of ["0", "-1", "1.5", "abc", "9007199254740992"])
    expect(() => value(n)).toThrow(/WILDBOTS_MAX_SCHEDULED_RUNS/);
});
