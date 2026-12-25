// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../src/client-api";
import { accountEpoch, adoptAccount, settleAccount } from "../src/app/account-epoch";
import { useSession } from "../src/app/use-session";
import { defaultPreferences, type Bootstrap } from "../src/shared/types";
import { FakeEventSource } from "./fake-event-source";
import { advance, mountRoot, unmountAll } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest({
    ...(await original<typeof import("../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

const START = Date.parse("2026-11-10T12:00:00Z");

const bootstrapWith = (ids: string[]): Bootstrap =>
  ({
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: { ...structuredClone(defaultPreferences), startPage: "assistant" },
    bots: ids.map((id) => ({
      id,
      name: id.toUpperCase(),
      shared: true,
      model: "test",
      activity: "idle",
    })),
    capabilities: { chat: { supported: true } },
    connection: { connected: true },
    csrfToken: "csrf-one",
  }) as unknown as Bootstrap;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let session: ReturnType<typeof useSession>;
function Harness() {
  session = useSession({ onFirstBootstrap() {}, onPreferencesRefused() {}, onBotGone() {} });
  return null;
}

beforeEach(() => {
  localStorage.clear();
  adoptAccount();
  vi.useFakeTimers({ now: START });
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
});

afterEach(async () => {
  await unmountAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useSession change-triggered refreshes", () => {
  it("runs a follow-up bootstrap when a roster notice arrives during an in-flight read", async () => {
    let roster = ["a"];
    let hold: ReturnType<typeof deferred<Bootstrap>> | null = null;
    let reads = 0;
    vi.mocked(api).mockImplementation(async <T>(path: string) => {
      if (path !== "/bootstrap?roster=lean") throw new Error(`Unexpected GET ${path}`);
      reads++;
      if (reads === 2) {
        hold = deferred<Bootstrap>();
        return (await hold.promise) as T;
      }
      return bootstrapWith(roster) as T;
    });

    await mountRoot().render(createElement(Harness));
    await advance(0);
    expect(session.boot?.bots.map((b) => b.id)).toEqual(["a"]);

    const stream = FakeEventSource.streams.values().next().value!;
    await act(async () => stream.connect());

    // First notice starts read #2, which is held while the server roster changes to ['a', 'b'].
    await act(async () => stream.emit("roster", "roster"));
    expect(reads).toBe(2);

    roster = ["a", "b"];
    await act(async () => stream.emit("roster", "roster"));

    await act(async () => hold!.resolve(bootstrapWith(["a"])));
    await advance(0);

    expect(reads).toBe(3);
    expect(session.boot?.bots.map((b) => b.id)).toEqual(["a", "b"]);
  });

  it("coalesces multiple roster notices during one in-flight read into a single follow-up", async () => {
    let roster = ["a"];
    const first = deferred<Bootstrap>();
    let reads = 0;
    vi.mocked(api).mockImplementation(async <T>(path: string) => {
      if (path !== "/bootstrap?roster=lean") throw new Error(`Unexpected GET ${path}`);
      reads++;
      if (reads === 2) return (await first.promise) as T;
      return bootstrapWith(roster) as T;
    });

    await mountRoot().render(createElement(Harness));
    await advance(0);
    const stream = FakeEventSource.streams.values().next().value!;
    await act(async () => stream.connect());

    await act(async () => stream.emit("roster", "roster"));
    expect(reads).toBe(2);

    roster = ["a", "b"];
    for (let i = 0; i < 5; i++) {
      await act(async () => stream.emit("roster", "roster"));
    }

    await act(async () => first.resolve(bootstrapWith(["a"])));
    await advance(0);

    // 1 initial + 1 held + 1 coalesced follow-up = 3 total (2 for the notice burst).
    expect(reads).toBe(3);
    expect(session.boot?.bots.map((b) => b.id)).toEqual(["a", "b"]);
  });

  it("shares one follow-up promise across refreshAfterChange callers", async () => {
    const first = deferred<Bootstrap>();
    let reads = 0;
    vi.mocked(api).mockImplementation(async <T>(path: string) => {
      if (path !== "/bootstrap?roster=lean") throw new Error(`Unexpected GET ${path}`);
      reads++;
      if (reads === 1) return bootstrapWith(["a"]) as T;
      if (reads === 2) return (await first.promise) as T;
      return bootstrapWith(["a", "c"]) as T;
    });

    await mountRoot().render(createElement(Harness));
    await advance(0);

    let p1!: Promise<Bootstrap | null>;
    let p2!: Promise<Bootstrap | null>;
    await act(async () => {
      void session.refresh();
      p1 = session.refreshAfterChange();
      p2 = session.refreshAfterChange();
    });
    expect(p1).toBe(p2);

    await act(async () => first.resolve(bootstrapWith(["a"])));
    const result = await p1;
    expect(reads).toBe(3);
    expect(result?.bots.map((b) => b.id)).toEqual(["a", "c"]);
  });

  it("runs the follow-up once after a failed first read, then leaves retries to backoff", async () => {
    const first = deferred<Bootstrap>();
    let reads = 0;
    vi.mocked(api).mockImplementation(async <T>(path: string) => {
      if (path !== "/bootstrap?roster=lean") throw new Error(`Unexpected GET ${path}`);
      reads++;
      if (reads === 1) return bootstrapWith(["a"]) as T;
      if (reads === 2) return (await first.promise) as T;
      throw new ApiError("Server unavailable", 503);
    });

    await mountRoot().render(createElement(Harness));
    await advance(0);

    let follow!: Promise<Bootstrap | null>;
    await act(async () => {
      void session.refresh();
      follow = session.refreshAfterChange();
    });

    await act(async () => first.reject(new ApiError("Temporary error", 502)));
    expect(await follow).toBeNull();
    // 1 initial + 1 failed first + 1 immediate follow-up = 3 reads.
    expect(reads).toBe(3);

    // Next retry happens on the scheduled backoff (1000 ms), not immediately.
    await advance(999);
    expect(reads).toBe(3);
    await advance(1);
    expect(reads).toBe(4);
  });

  const expired = () =>
    new Response(JSON.stringify({ error: "Sign in required", code: "session_expired" }), {
      status: 401,
    });
  it.each([
    [
      "another request is refused",
      async () => {
        const { api: realApi } =
          await vi.importActual<typeof import("../src/client-api")>("../src/client-api");
        await expect(realApi("/bots/a/draft")).rejects.toThrow(/sign/i);
      },
    ],
    [
      "the household stream is turned away",
      async () => FakeEventSource.streams.values().next().value!.fail(),
    ],
  ])("asks for a sign-in at once when %s", async (_when, end) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => expired()),
    );
    let signedIn = true;
    vi.mocked(api).mockImplementation(async <T>() => {
      if (signedIn) return bootstrapWith(["a"]) as T;
      throw new ApiError("Sign in required", 401, "session_expired");
    });
    await mountRoot().render(createElement(Harness));
    await advance(0);
    expect(session.auth).toBe(false);

    // The account ending is what makes the app start again at the sign-in screen.
    const before = accountEpoch.current;
    signedIn = false;
    await act(end);
    await advance(0);
    expect(accountEpoch.current).toBe(before + 1);
  });

  it("asks again when a bootstrap let in before the sign-in ended answers after it", async () => {
    const early = deferred<Bootstrap>();
    let reads = 0;
    vi.mocked(api).mockImplementation(async <T>() => {
      reads++;
      if (reads === 1) return bootstrapWith(["a"]) as T;
      if (reads === 2) return (await early.promise) as T;
      throw new ApiError("Sign in required", 401, "session_expired");
    });
    await mountRoot().render(createElement(Harness));
    await advance(0);
    const before = accountEpoch.current;
    await act(async () => {
      void session.refresh();
      FakeEventSource.streams.values().next().value!.fail();
    });
    await act(async () => early.resolve(bootstrapWith(["a"])));
    await advance(0);
    expect(accountEpoch.current).toBe(before + 1);
  });

  it("keeps the app open when one refused request turns out to be signed in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => expired()),
    );
    const { api: realApi } =
      await vi.importActual<typeof import("../src/client-api")>("../src/client-api");
    vi.mocked(api).mockImplementation(async <T>() => bootstrapWith(["a"]) as T);
    await mountRoot().render(createElement(Harness));
    await advance(0);
    await act(async () => {
      await realApi("/bots/a/draft").catch(() => {});
    });
    await advance(0);
    expect(session.auth).toBe(false);
    expect(session.boot?.bots).toHaveLength(1);
  });

  it("drops a pending follow-up on 401 refusal, account epoch change, and unmount", async () => {
    const first = deferred<Bootstrap>();
    let reads = 0;
    vi.mocked(api).mockImplementation(async <T>(path: string) => {
      if (path !== "/bootstrap?roster=lean") throw new Error(`Unexpected GET ${path}`);
      reads++;
      if (reads === 1) return bootstrapWith(["a"]) as T;
      return (await first.promise) as T;
    });

    await mountRoot().render(createElement(Harness));
    await advance(0);

    // 401 refusal drops the follow-up.
    let follow!: Promise<Bootstrap | null>;
    await act(async () => {
      void session.refresh();
      follow = session.refreshAfterChange();
    });
    await act(async () => first.reject(new ApiError("Unauthorized", 401)));
    expect(await follow).toBeNull();
    expect(reads).toBe(2);

    // Account epoch change drops the follow-up.
    const second = deferred<Bootstrap>();
    vi.mocked(api).mockImplementation(async <T>() => {
      reads++;
      return (await second.promise) as T;
    });
    await act(async () => {
      void session.refresh();
      follow = session.refreshAfterChange();
    });
    settleAccount({ user: "two" });
    await act(async () => second.resolve(bootstrapWith(["a"])));
    expect(await follow).toBeNull();
    expect(reads).toBe(3);

    // Unmount drops the follow-up immediately.
    const third = deferred<Bootstrap>();
    vi.mocked(api).mockImplementation(async <T>() => {
      reads++;
      return (await third.promise) as T;
    });
    await act(async () => {
      void session.refresh();
      follow = session.refreshAfterChange();
    });
    await unmountAll();
    expect(await follow).toBeNull();
    third.resolve(bootstrapWith(["a"]));
    await advance(0);
    expect(reads).toBe(4);
  });
});
