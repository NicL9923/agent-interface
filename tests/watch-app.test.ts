/** Outage alerts from outside the app: .agents/tools/watch-app.mjs against local servers. */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type RequestListener } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const tool = resolve(".agents/tools/watch-app.mjs");
const hour = 3600_000;

let tmp: string;
let origin: string;
const servers: Server[] = [];
/** What the fake app and receivers answer, and what reached them. */
let app: { ok: boolean; checks: Record<string, { status: string; detail: string }> };
let webhookStatus: number;
let posts: { headers: IncomingHttpHeaders; body: string }[];
let pings: number;

const listen = (server: Server) =>
  new Promise<number>((done) => {
    servers.push(server);
    server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port));
  });
const handle: RequestListener = (request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    if (request.url === "/hook") {
      if (webhookStatus === 200) posts.push({ headers: request.headers, body });
      response.writeHead(webhookStatus).end();
    } else if (request.url === "/ping") {
      pings++;
      response.end("OK");
    } else {
      response.writeHead(app.ok ? 200 : 503, { "content-type": "application/json" });
      response.end(JSON.stringify(app));
    }
  });
};

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "wildbots-watch-"));
  app = { ok: true, checks: { apns: { status: "ok", detail: "" } } };
  webhookStatus = 200;
  posts = [];
  pings = 0;
  origin = `http://127.0.0.1:${await listen(createServer(handle))}`;
});
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  rmSync(tmp, { recursive: true, force: true });
});

function watch(
  settings: Record<string, string>,
  { args = [] as string[], env = {} as NodeJS.ProcessEnv } = {},
) {
  const file = join(tmp, "app.env");
  const values = {
    APP_ORIGIN: origin,
    ALERT_LOCAL_URL: `${origin}/api/health/ready`,
    ALERT_STATE_FILE: join(tmp, "state.json"),
    ALERT_RETRY_SECONDS: "0",
    ALERT_DISK_MIN_GB: "0",
    ...settings,
  };
  writeFileSync(
    file,
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
  return new Promise<{ code: number; out: string }>((done) => {
    execFile(
      process.execPath,
      [tool, "--env", file, "--env", join(tmp, "absent.env"), ...args],
      { env: { ...process.env, ...env } },
      (error, stdout, stderr) =>
        done({ code: error ? Number(error.code) : 0, out: stdout + stderr }),
    );
  });
}
const both = () => ({ ALERT_WEBHOOK_URL: `${origin}/hook`, ALERT_PING_URL: `${origin}/ping` });

describe("outage alerts", () => {
  it("does nothing until a destination is configured", async () => {
    app.ok = false;
    const result = await watch({});
    expect(result).toMatchObject({ code: 0, out: expect.stringContaining("Alerts are off") });
    expect((await watch({}, { args: ["--dry-run"] })).out).toContain("answered 503");
    expect([posts.length, pings]).toEqual([0, 0]);
  });

  it("pings while healthy, says an outage once, repeats it daily and reports recovery", async () => {
    expect((await watch(both())).code).toBe(0);
    expect([posts.length, pings]).toEqual([0, 1]);

    app.ok = false;
    await watch(both());
    await watch(both());
    expect([posts.length, pings]).toEqual([1, 1]);
    expect(posts[0]).toMatchObject({
      headers: { title: "WildBots needs attention", priority: "high" },
      body: "The public readiness check answered 503.",
    });
    const state = join(tmp, "state.json");
    const sent = JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(state, JSON.stringify({ ...sent, sentAt: sent.sentAt - 25 * hour }));
    await watch(both());
    expect(posts).toHaveLength(2);

    app.ok = true;
    await watch(both());
    expect(posts[2]).toMatchObject({ headers: { title: "WildBots recovered" } });
    expect(pings).toBe(2);
  });

  it("still alerts when its own saved state is damaged", async () => {
    writeFileSync(join(tmp, "state.json"), "{");
    app.ok = false;
    expect((await watch(both())).code).toBe(0);
    expect(posts).toHaveLength(1);
  });

  it("raises a push channel the app reports, without repeating its detail to a third party", async () => {
    app.checks = {
      apns: { status: "warn", detail: "secret detail" },
      webPush: { status: "ok", detail: "" },
      backup: { status: "warn", detail: "measured separately" },
    };
    await watch(both());
    expect(posts[0].body).toBe(
      "iPhone and iPad notification delivery needs attention; see readiness on the host.",
    );
    expect(pings).toBe(0);
  });

  it("judges daily and off-host backup age separately", async () => {
    const backups = join(tmp, "backups");
    const settings = {
      ...both(),
      ALERT_WEBHOOK_FORMAT: "json",
      APP_BACKUP_DIR: backups,
      OFFHOST_BACKUP_DESTINATION: "nas:backups",
    };
    mkdirSync(join(backups, "daily"), { recursive: true });
    mkdirSync(join(backups, "predeploy"));
    writeFileSync(join(backups, "predeploy/agent-interface-x.sqlite.gz"), "x");
    await watch(settings);
    expect(JSON.parse(posts[0].body)).toEqual({
      title: "WildBots needs attention",
      status: "problem",
      text: "There is no daily backup.\nNo off-host backup has completed.",
    });

    writeFileSync(join(backups, "daily/agent-interface-x.sqlite.gz"), "x");
    writeFileSync(
      join(backups, "offhost-status.json"),
      JSON.stringify({ lastSuccessAt: new Date(Date.now() - 50 * hour).toISOString() }),
    );
    await watch(settings);
    expect(JSON.parse(posts[1].body).text).toBe("The newest off-host backup is 50 h old.");

    const old = new Date(Date.now() - 40 * hour);
    utimesSync(join(backups, "daily/agent-interface-x.sqlite.gz"), old, old);
    writeFileSync(
      join(backups, "offhost-status.json"),
      JSON.stringify({ lastSuccessAt: new Date().toISOString(), skippedFiles: 0 }),
    );
    await watch(settings);
    expect(JSON.parse(posts[2].body).text).toBe("The newest daily backup is 40 h old.");
  });

  it("warns on low disk", async () => {
    await watch({
      ...both(),
      APP_DATABASE: join(tmp, "app.sqlite"),
      ALERT_DISK_MIN_GB: "1000000000",
    });
    expect(posts[0].body).toMatch(/^Only [\d.]+ GB of disk is free\.$/);
  });

  it("tries again next run when the webhook refuses, and hides the URLs in its errors", async () => {
    app.ok = false;
    webhookStatus = 500;
    const failed = await watch(both());
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("answered 500");
    expect(failed.out).not.toContain("/hook");
    webhookStatus = 200;
    await watch(both());
    expect(posts).toHaveLength(1);
  });

  it("checks the public certificate's expiry and trust", async () => {
    const key = join(tmp, "key.pem"),
      cert = join(tmp, "cert.pem");
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"],
        ...["-keyout", key, "-out", cert, "-days", "5", "-subj", "/CN=localhost"],
        ...["-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
      ],
      { stdio: "ignore" },
    );
    const port = await listen(
      createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, handle),
    );
    const settings = { ...both(), ALERT_CHECK_URL: `https://127.0.0.1:${port}/api/health/ready` };
    const trusted = { env: { NODE_EXTRA_CA_CERTS: cert } };
    await watch(settings, trusted);
    expect(posts[0].body).toBe("The HTTPS certificate expires in 4 day(s).");
    await watch({ ...settings, ALERT_CERT_MIN_DAYS: "2" }, trusted);
    expect(posts[1].headers.title).toBe("WildBots recovered");
    await watch(settings);
    expect(posts[2].body).toContain("certificate could not be verified");
    expect(posts[2].body).toContain("did not answer");
  });
});
