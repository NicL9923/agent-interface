import { afterEach, describe, expect, it, vi } from "vitest";
import { fileSigner } from "../../src/server/file-signer.js";
import { createHarnessRuntime } from "../../src/server/harness/runtime.js";
import { cleanupTurnFixtures, ScriptedDriver, turnFixture } from "../turn-engine-fixture.js";

const restarted: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of restarted.splice(0)) await close();
  await cleanupTurnFixtures();
});

const NOTICE = "The assistants were interrupted by a restart. Send a message to continue.";

type Fixture = Awaited<ReturnType<typeof turnFixture>>;

/** A second server on the same database, as after a restart. */
function restart(fixture: Fixture) {
  const driver = new ScriptedDriver();
  const runtime = createHarnessRuntime({
    store: fixture.store,
    files: fileSigner(fixture.store.files.fileKeys()),
    workspaceRoot: `${fixture.directory}/sandbox`,
    drivers: { codex: driver },
  });
  restarted.push(() => runtime.close());
  return runtime;
}

async function discussing() {
  const fixture = await turnFixture();
  const room = await fixture.room();
  await room.send("What should we plant?");
  const session = await fixture.driver.session();
  return { fixture, room, session };
}

const notices = (texts: string[]) => texts.filter((text) => text === NOTICE);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a group discussion cut off by a restart", () => {
  it("leaves a notice in the room after a clean shutdown, once", async () => {
    const { fixture, room } = await discussing();

    await fixture.runtime.close();
    await settle();
    expect(notices(room.texts())).toHaveLength(0);
    await restart(fixture).close();
    restart(fixture);

    expect(room.texts()).toEqual(["What should we plant?", NOTICE]);
  });

  it("leaves a notice in the thread after a crash", async () => {
    const { fixture, room } = await discussing();

    restart(fixture);

    const messages = fixture.store.nativeGroups.listMessages(room.roomId);
    expect(messages.map(({ text }) => text)).toEqual(["What should we plant?", NOTICE]);
    expect(messages[1]).toMatchObject({ senderKind: "system", threadId: messages[0]!.id });
  });

  it.each([
    [
      "answered",
      async ({ session }: Awaited<ReturnType<typeof discussing>>) => session.complete("Beans."),
    ],
    ["failed", async ({ session }: Awaited<ReturnType<typeof discussing>>) => session.fail("No.")],
    [
      "was stopped",
      async ({ fixture, room }: Awaited<ReturnType<typeof discussing>>) => {
        await fixture.runtime.groupRequest({
          operation: "stop",
          roomId: room.roomId,
          requestId: "stop",
        });
      },
    ],
  ])("says nothing about a discussion that %s before the restart", async (_, end) => {
    const running = await discussing();
    await end(running);
    await vi.waitFor(async () => {
      const state = await running.fixture.runtime.groupRequest({
        operation: "state",
        roomId: running.room.roomId,
      });
      expect(state).toMatchObject({ driver_status: { running: false } });
    });
    await running.fixture.runtime.close();

    restart(running.fixture);

    expect(notices(running.room.texts())).toHaveLength(0);
  });
});
