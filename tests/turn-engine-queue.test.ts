import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installAuth } from "../src/server/auth.js";
import { installBotAccess } from "../src/server/bot-access.js";
import { loadConfig } from "../src/server/config.js";
import { fileSigner } from "../src/server/file-signer.js";
import { createHarnessRuntime } from "../src/server/harness/runtime.js";
import { errorHandler } from "../src/server/http-error.js";
import { installQueueRoutes } from "../src/server/queue-routes.js";
import type { QueueListResponse } from "../src/shared/queue.js";
import { signIn } from "./helpers/server.js";
import { cleanupTurnFixtures, ScriptedDriver, turnFixture } from "./turn-engine-fixture.js";

const apps: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of apps.splice(0)) await close();
  await cleanupTurnFixtures();
});

const origin = "http://127.0.0.1:3000";
/** Long enough for any automatic dispatch, which runs in a microtask, to have happened. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const turns = (driver: ScriptedDriver) =>
  driver.opened.flatMap((session) => session.turns.map((input) => ({ session, input })));
const sent = (driver: ScriptedDriver) => turns(driver).map(({ input }) => input.text);

/** The `number`th turn the harness was asked to run, counting across sessions. */
const turn = (driver: ScriptedDriver, number: number) =>
  vi.waitFor(
    () => {
      expect(turns(driver).length).toBeGreaterThanOrEqual(number);
      return turns(driver)[number - 1]!.session;
    },
    { interval: 5 },
  );

async function queueApp(fixture: Awaited<ReturnType<typeof turnFixture>>) {
  const app = Fastify();
  apps.push(() => app.close());
  await app.register(cookie);
  await installAuth(app, fixture.store, loadConfig({ APP_ORIGIN: origin, LOCAL_DEV_AUTH: "true" }));
  app.setErrorHandler(errorHandler({ production: true }));
  const roster = installBotAccess(app, fixture.store, fixture.runtime);
  installQueueRoutes(app, {
    store: fixture.store,
    roster,
    runtime: fixture.runtime,
    requireCapability: async () => {},
  });
  const headers = signIn(fixture.store, origin, "local-one");
  const url = `/api/bots/${fixture.bot.id}/queue`;
  const read = async () => {
    const result = await app.inject({ url, headers });
    expect(result.statusCode).toBe(200);
    return result.json<QueueListResponse>();
  };
  return {
    read,
    async sendNow(text: string) {
      const item = (await read()).items.find((entry) => entry.text === text)!;
      const result = await app.inject({
        method: "POST",
        url: `${url}/${item.id}/send-now`,
        headers,
      });
      expect(result.statusCode).toBe(200);
      return result.json<QueueListResponse>();
    },
  };
}

/** Sends `count` messages and fails the first `failures` turns. */
async function failing(count: number, failures: number) {
  const fixture = await turnFixture();
  for (let index = 1; index <= count; index += 1) await fixture.submit(`message-${index}`);
  for (let index = 1; index <= failures; index += 1)
    (await turn(fixture.driver, index)).fail("The model refused.");
  await settle();
  return fixture;
}

describe("messages queued behind a failed turn", () => {
  it("send after the failure", async () => {
    const fixture = await failing(2, 1);
    await turn(fixture.driver, 2);
    expect(sent(fixture.driver)[1]).toContain("message-2");
  });

  it("wait after two failures in a row, and the queue says why", async () => {
    const fixture = await failing(3, 2);
    const app = await queueApp(fixture);

    expect(turns(fixture.driver)).toHaveLength(2);
    expect(await app.read()).toMatchObject({
      paused: "failures",
      items: [{ text: "message-3" }],
    });
  });

  it("still go out when saving the send fails for a moment", async () => {
    const fixture = await failing(3, 2);
    const app = await queueApp(fixture);
    fixture.store.db.exec(
      "CREATE TRIGGER fault BEFORE INSERT ON transcript_messages BEGIN SELECT RAISE(ABORT,'no room'); END",
    );
    await app.sendNow("message-3");
    fixture.store.db.exec("DROP TRIGGER fault");

    // The retry carries the person's request past the pause.
    await vi.waitFor(() => expect(turns(fixture.driver)).toHaveLength(3), { timeout: 3000 });
    expect(sent(fixture.driver)[2]).toContain("message-3");
  });

  it("keep sending when a success separates two failures", async () => {
    const fixture = await turnFixture();
    for (const text of ["one", "two", "three", "four"]) await fixture.submit(text);
    (await turn(fixture.driver, 1)).fail("The model refused.");
    (await turn(fixture.driver, 2)).complete("Done.");
    (await turn(fixture.driver, 3)).fail("The model refused.");
    await turn(fixture.driver, 4);
  });

  it("stay paused across a restart", async () => {
    const fixture = await failing(3, 2);
    await fixture.runtime.close();
    const driver = new ScriptedDriver();
    const restarted = createHarnessRuntime({
      store: fixture.store,
      files: fileSigner(fixture.store.files.fileKeys()),
      workspaceRoot: `${fixture.directory}/sandbox`,
      drivers: { codex: driver },
    });
    apps.push(() => restarted.close());
    await settle();

    expect(turns(driver)).toHaveLength(0);
    expect(fixture.store.queue.list(fixture.bot.id)).toMatchObject([{ text: "message-3" }]);
  });

  it("resume in order when a person sends another message", async () => {
    const fixture = await failing(3, 2);
    await fixture.submit("message-4");
    (await turn(fixture.driver, 3)).complete("Done.");
    await turn(fixture.driver, 4);

    expect(sent(fixture.driver)[2]).toContain("message-3");
    expect(sent(fixture.driver)[3]).toContain("message-4");
  });

  it("send now sends while the assistant is idle, and pauses again if that fails too", async () => {
    const fixture = await failing(4, 2);
    const app = await queueApp(fixture);

    const snapshot = await app.sendNow("message-4");
    expect(snapshot.paused).toBeUndefined();
    (await turn(fixture.driver, 3)).fail("The model refused.");
    await settle();

    expect(sent(fixture.driver)[2]).toContain("message-4");
    expect(turns(fixture.driver)).toHaveLength(3);
    expect(await app.read()).toMatchObject({ paused: "failures", items: [{ text: "message-3" }] });
  });

  it("wait for a person after a stopped reply, until send now", async () => {
    const fixture = await turnFixture();
    await fixture.submit("first");
    await fixture.submit("second");
    await turn(fixture.driver, 1);
    await fixture.runtime.stop(fixture.bot.id);
    await settle();
    const app = await queueApp(fixture);

    expect(await app.read()).toMatchObject({ paused: "interrupted" });
    expect(turns(fixture.driver)).toHaveLength(1);
    await app.sendNow("second");
    await turn(fixture.driver, 2);
    expect(sent(fixture.driver)[1]).toContain("second");
  });

  it("report no pause while a reply runs", async () => {
    const fixture = await turnFixture();
    await fixture.submit("first");
    await fixture.submit("second");
    await turn(fixture.driver, 1);
    const app = await queueApp(fixture);

    expect((await app.read()).paused).toBeUndefined();
  });
});
