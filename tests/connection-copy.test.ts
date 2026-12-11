// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionAnnouncer,
  connectionCopy,
  type ConnectionState,
  needsSetup,
  RESTORED_MS,
} from "../src/components/ConnectionPanel";
import type { RuntimeStatus } from "../src/shared/types";
import { advance, mountRoot, type Mount } from "./ui-harness";

// What the connection notice and the app's live region say. The rules a person would notice broken:
// it never mentions a draft that does not exist, it says one line until a loss lasts, and the most
// certain fact wins when several are true at once. The iOS app asserts the same vectors.
type CopyCase = {
  name: string;
  state: Omit<ConnectionState, "connection"> & { connected?: boolean; code?: string };
  copy: { title: string; detail?: string; setup?: boolean };
};
const vectors = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "../ios/AgentInterfaceTests/Vectors/connection-copy.json"),
    "utf8",
  ),
) as { cases: CopyCase[] };
const status = ({ connected = false, code }: CopyCase["state"]) =>
  ({ connected, ...(code !== undefined && { code }) }) as RuntimeStatus;
const down = (code?: string) => status({ code });

describe("what the connection notice says", () => {
  it.each(vectors.cases.map((item) => [item.name, item] as const))("%s", (_, { state, copy }) => {
    const { connected: _connected, code: _code, ...rest } = state;
    const connection = status(state);
    expect(connectionCopy({ ...rest, connection })).toEqual(copy);
    if (!rest.offline && !rest.appUnavailable && !rest.chatOnly)
      expect(needsSetup(connection)).toBe(copy.setup === true);
  });

  it("never mentions a draft while only live updates are late", () => {
    const live = connectionCopy({
      connection: { connected: true },
      liveOnly: true,
      hasDraft: true,
    });
    expect(live.detail).not.toMatch(/draft/i);
  });

  it("lets live updates being late win over everything but being offline", () => {
    const everything = {
      connection: down("not_configured"),
      appUnavailable: true,
      chatOnly: true,
      lasting: true,
    };
    expect(connectionCopy({ ...everything, offline: true, liveOnly: true }).title).toBe(
      "You're offline",
    );
    expect(connectionCopy({ ...everything, liveOnly: true }).title).toBe(
      "Live updates are delayed",
    );
  });
});

describe("what the live region says on outage and recovery", () => {
  let mount: Mount;
  beforeEach(() => {
    vi.useFakeTimers();
    mount = mountRoot();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const say = (props: { shown: boolean; recoveries?: number }) =>
    mount.render(
      createElement(ConnectionAnnouncer, {
        shown: props.shown,
        recoveries: props.recoveries ?? 0,
        connection: { connected: !props.shown } as RuntimeStatus,
      }),
    );
  const said = () => mount.container.querySelector("[data-connection-announcer]")!.textContent;

  it("announces recovery briefly and then clears", async () => {
    await say({ shown: true, recoveries: 0 });
    expect(said()).toBe("Reconnecting…");
    await say({ shown: false, recoveries: 1 });
    expect(said()).toBe("Connected again.");
    await advance(RESTORED_MS);
    expect(said()).toBe("");
  });
});
