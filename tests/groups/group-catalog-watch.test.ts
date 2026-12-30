import { setTimeout as realDelay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/server/config.js";
import {
  GROUP_CATALOG_POLL_MS,
  GROUP_CATALOG_WRITE_FLOOR_MS,
  GroupCatalogWatch,
} from "../../src/server/group-catalog-watch.js";
import type { GroupEvent, GroupRequest, GroupRoom } from "../../src/shared/collaboration.js";
import type { Runtime } from "../../src/shared/types.js";
import { botFixture } from "../helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "../helpers/server.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("group catalog watch", () => {
  // Each person's catalog is whatever `catalogs` says now; the read counts how often the runtime is asked.
  function setup() {
    const catalogs = new Map<string, string>([
      ["one", "a"],
      ["two", "b"],
    ]);
    const read = vi.fn(async (_userIds: string[]) => {
      const now = new Map(catalogs);
      return (userId: string) => now.get(userId) ?? "";
    });
    return { catalogs, read, watch: new GroupCatalogWatch(read) };
  }

  it("shares one check every 30 seconds across streams and stops with the last one", async () => {
    vi.useFakeTimers();
    const { read, watch } = setup();
    const stops = [
      watch.watch("one", vi.fn()),
      watch.watch("one", vi.fn()),
      watch.watch("two", vi.fn()),
    ];
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith(["one", "two"]);
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS - 1);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    stops[0]!();
    stops[1]!();
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenLastCalledWith(["two"]);
    stops[2]!();
    expect(watch.watching).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * GROUP_CATALOG_POLL_MS);
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tells only the people whose catalog changed, and nobody while nothing changed", async () => {
    vi.useFakeTimers();
    const { catalogs, watch } = setup();
    const one = vi.fn(),
      two = vi.fn();
    watch.watch("one", one);
    watch.watch("two", two);
    await vi.advanceTimersByTimeAsync(0);
    expect(
      [one.mock.calls.length, two.mock.calls.length],
      "the first check tells each starting stream once",
    ).toEqual([1, 1]);
    one.mockClear();
    two.mockClear();
    await vi.advanceTimersByTimeAsync(3 * GROUP_CATALOG_POLL_MS);
    expect([one.mock.calls.length, two.mock.calls.length]).toEqual([0, 0]);
    catalogs.set("one", "a2");
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect([one.mock.calls.length, two.mock.calls.length]).toEqual([1, 0]);
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(one).toHaveBeenCalledTimes(1);
    watch.close();
  });

  it("tells a later viewer once as it joins, from the last check, then only about a later change", async () => {
    vi.useFakeTimers();
    const { catalogs, read, watch } = setup();
    watch.watch("one", vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const two = vi.fn();
    watch.watch("two", two);
    // Joining a running watch adds no read of its own, and hears at once that its catalog is known.
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(1);
    two.mockClear();
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(two).not.toHaveBeenCalled();
    catalogs.set("two", "b2");
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(two).toHaveBeenCalledTimes(1);
    watch.close();
  });

  it("checks soon after a write through the app, sharing one check for a burst, then waits the full interval", async () => {
    vi.useFakeTimers();
    const { catalogs, read, watch } = setup();
    const one = vi.fn();
    watch.watch("one", one);
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_WRITE_FLOOR_MS);
    one.mockClear();
    catalogs.set("one", "sent");
    for (let index = 0; index < 5; index++) watch.changed();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(one).toHaveBeenCalledTimes(1);
    // A write right after a check waits out the floor.
    watch.changed();
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_WRITE_FLOOR_MS - 1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS - 1);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(4);
    watch.close();
    // Without a viewer a write reads nothing.
    watch.changed();
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("tells a starting stream about a change its client's own read may have missed", async () => {
    vi.useFakeTimers();
    const { catalogs, watch } = setup();
    const one = vi.fn();
    // The client read "a" as it connected; the room changed before the first check read it.
    watch.watch("one", one);
    catalogs.set("one", "a2");
    await vi.advanceTimersByTimeAsync(0);
    expect(one).toHaveBeenCalledTimes(1);
    watch.close();
  });

  it("tells a starting stream once its first successful check lands, even after the runtime failed", async () => {
    vi.useFakeTimers();
    const { read, watch } = setup();
    const one = vi.fn();
    read.mockRejectedValueOnce(new Error("coordinator down"));
    watch.watch("one", one);
    await vi.advanceTimersByTimeAsync(0);
    expect(one).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(one).toHaveBeenCalledTimes(1);
    watch.close();
  });

  it("never runs a second runtime read while one from before a reconnect is still running", async () => {
    vi.useFakeTimers();
    const { read, watch } = setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    read.mockImplementationOnce(async () => {
      await held;
      return () => "a";
    });
    let running = 0,
      most = 0;
    const counted = read.getMockImplementation()!;
    read.mockImplementation(async (userIds: string[]) => {
      running++;
      most = Math.max(most, running);
      try {
        return await counted(userIds);
      } finally {
        running--;
      }
    });
    // The first read hangs; streams drop and reconnect three times meanwhile.
    for (let cycle = 0; cycle < 3; cycle++) {
      const stop = watch.watch("one", vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      stop();
    }
    const one = vi.fn();
    watch.watch("one", one);
    await vi.advanceTimersByTimeAsync(0);
    expect(read, "later checks wait for the hung read").toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
    expect(one, "the reconnected stream hears from the read that followed").toHaveBeenCalledTimes(
      1,
    );
    watch.close();
  });

  it("starts a later stream fresh when a listener ended the last stream during a check", async () => {
    vi.useFakeTimers();
    const { catalogs, watch } = setup();
    let stop: () => void = () => {};
    stop = watch.watch("one", () => stop());
    // The first check tells the starting stream, whose listener ends it: nothing it saw may linger.
    await vi.advanceTimersByTimeAsync(0);
    expect(watch.watching).toBe(0);
    // The client reads "b" as it reconnects; the catalog is back to "a" by the first check.
    catalogs.set("one", "b");
    const later = vi.fn();
    watch.watch("one", later);
    catalogs.set("one", "a");
    await vi.advanceTimersByTimeAsync(0);
    expect(later).toHaveBeenCalledTimes(1);
    watch.close();
  });

  it("says nothing to a stream that ended before its joining notice", async () => {
    vi.useFakeTimers();
    const { watch } = setup();
    watch.watch("one", vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const gone = vi.fn();
    watch.watch("one", gone)();
    await vi.advanceTimersByTimeAsync(0);
    expect(gone).not.toHaveBeenCalled();
    watch.close();
  });

  it("keeps what it saw when the runtime fails, and tries again at the next check", async () => {
    vi.useFakeTimers();
    const { catalogs, read, watch } = setup();
    const one = vi.fn();
    watch.watch("one", one);
    await vi.advanceTimersByTimeAsync(0);
    one.mockClear();
    read.mockRejectedValueOnce(new Error("coordinator down"));
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(one).not.toHaveBeenCalled();
    catalogs.set("one", "a2");
    await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
    expect(one).toHaveBeenCalledTimes(1);
    watch.close();
  });
});

describe("groups notices on the household stream", () => {
  const origin = "https://app.example.invalid";
  const member = (profile: string) => ({
    member_id: profile,
    profile,
    handle: profile,
    display_name: profile,
  });
  async function setup() {
    // "secret" is one's personal assistant, so only one can open the room it is in.
    const rooms: GroupRoom[] = [
      {
        room_id: "shared",
        name: "Supper",
        members: [member("ranch"), member("planner")],
        latest_seq: 1,
      },
      {
        room_id: "private",
        name: "Taxes",
        members: [member("ranch"), member("secret")],
        latest_seq: 1,
      },
    ];
    const logs = new Map<string, GroupEvent[]>(rooms.map((room) => [room.room_id, []]));
    const post = (roomId: string, text: string, kind = "message.member") => {
      const room = rooms.find((item) => item.room_id === roomId)!;
      room.latest_seq = (room.latest_seq ?? 0) + 1;
      const event: GroupEvent = {
        event_id: `${roomId}-${room.latest_seq}`,
        seq: room.latest_seq,
        kind,
        created_at: 1_800_000_000,
        actor: { kind: "member", id: "ranch" },
        payload: { text, member_id: "ranch" },
      };
      logs.get(roomId)!.push(event);
      return event;
    };
    const groupRequest = vi.fn(async (input: GroupRequest) => {
      if (input.operation === "list")
        return { supported: true, canSend: true, rooms: structuredClone(rooms) };
      if (input.operation === "log")
        return {
          events: logs.get(input.roomId)!.filter((event) => event.seq > input.since),
          cursor: 0,
          latest_seq: 0,
          has_more: false,
        };
      if (input.operation === "send")
        return { event: post(input.roomId, input.text, "message.user") };
      const room = rooms.find((item) => item.room_id === (input as { roomId: string }).roomId);
      if (!room) throw Object.assign(new Error("Group chat not found"), { statusCode: 404 });
      return {
        room: structuredClone(room),
        driver_status: { running: true, working: false, blocked: false, pending_actions: [] },
      };
    });
    const runtime: Runtime = fakeRuntime({
      groupRequest,
      status: async () => ({ connected: true }),
      close: async () => {},
      capabilities: async () => new Proxy({}, { get: () => ({ supported: true }) }) as never,
      listBots: async () => [
        botFixture({ id: "ranch" }),
        botFixture({ id: "planner" }),
        botFixture({ id: "secret", shared: false, ownerId: "one" }),
      ],
    });
    const config = loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: origin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "one@example.invalid,two@example.invalid",
    });
    const { app, store } = await createApp(config, runtime, { background: false });
    store.presentations.savePresentation("secret", { shared: false, ownerId: "one" });
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const one = signIn(store, origin, "one"),
      two = signIn(store, origin, "two");
    const lists = () =>
      groupRequest.mock.calls.filter(([input]) => input.operation === "list").length;
    return { app, base, one, two, post, lists, rooms };
  }
  // Reads a stream as it arrives, so a test can check what it has said so far.
  async function listen(base: string, path: string, headers: Record<string, string>) {
    const response = await fetch(`${base}${path}`, { headers: { cookie: headers.cookie! } });
    expect(response.status).toBe(200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const heard = { text: "", close: () => reader.cancel() };
    void (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        heard.text += chunk.value;
      }
    })().catch(() => {});
    return heard;
  }
  // Only the check's timer is virtual. Sockets stay real, so wait in real time for delivered frames
  // instead of assuming a fixed count of setImmediate turns finishes loopback I/O.
  async function waitFor(ready: () => boolean, message = "Stream never got there", ms = 5_000) {
    const deadline = performance.now() + ms;
    while (!ready()) {
      if (performance.now() > deadline) throw new Error(message);
      await realDelay(5);
    }
  }
  async function flushSockets(ms = 25) {
    await realDelay(ms);
  }
  const notices = (heard: { text: string }) =>
    heard.text.split("event: groups\ndata: groups\n\n").length - 1;

  it("tells each person when a room they can open changes outside the app, never about one they cannot", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let closed = 0;
      s.app.server.on("request", (_req, response) => response.once("close", () => closed++));
      const one = await listen(s.base, "/api/events", s.one),
        two = await listen(s.base, "/api/events", s.two);
      // A stream that watches a room hears catalog changes too.
      const room = await listen(s.base, "/api/events?group=shared", s.two);
      await waitFor(
        () =>
          one.text.includes("retry:") &&
          two.text.includes("retry:") &&
          room.text.includes("retry:"),
        "Streams never opened",
      );
      await vi.advanceTimersByTimeAsync(0);
      await waitFor(
        () => notices(one) === 1 && notices(two) === 1 && notices(room) === 1,
        "Initial catalog notice never arrived",
      );
      expect(s.lists(), "one shared check for the opening streams").toBe(1);
      s.post("shared", "The smoker is free Sunday.");
      await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
      await waitFor(
        () => notices(one) === 2 && notices(two) === 2 && notices(room) === 2,
        "Shared room update notice never arrived",
      );
      s.post("private", "The receipts are filed.");
      await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
      await waitFor(() => notices(one) === 3, "Private room notice never arrived for owner");
      await flushSockets();
      expect([notices(one), notices(two), notices(room)]).toEqual([3, 2, 2]);
      // A renamed room is a change; a quiet interval is not.
      s.rooms[0]!.name = "Sunday supper";
      await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
      await waitFor(
        () => notices(one) === 4 && notices(two) === 3 && notices(room) === 3,
        "Renamed room notice never arrived",
      );
      await vi.advanceTimersByTimeAsync(GROUP_CATALOG_POLL_MS);
      await flushSockets();
      expect([notices(one), notices(two), notices(room)]).toEqual([4, 3, 3]);
      await Promise.all([one.close(), two.close(), room.close()]);
      await waitFor(() => closed === 3, "Server still has open streams");
      const reads = s.lists();
      await vi.advanceTimersByTimeAsync(3 * GROUP_CATALOG_POLL_MS);
      await flushSockets();
      expect(s.lists(), "no stream, no checks").toBe(reads);
    } finally {
      vi.useRealTimers();
      await s.app.close();
    }
  });

  it("tells a device that connects while another is open at once, with no extra runtime read", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const phone = await listen(s.base, "/api/events", s.one);
      await waitFor(() => phone.text.includes("retry:"), "Phone stream never opened");
      await vi.advanceTimersByTimeAsync(0);
      await waitFor(() => notices(phone) === 1, "Initial notice never arrived on phone");
      const reads = s.lists();
      const laptop = await listen(s.base, "/api/events", s.one);
      await waitFor(() => notices(laptop) === 1, "Joining notice never arrived on laptop");
      await flushSockets();
      expect([notices(phone), s.lists()]).toEqual([1, reads]);
      await Promise.all([phone.close(), laptop.close()]);
    } finally {
      vi.useRealTimers();
      await s.app.close();
    }
  });

  it("tells everyone who can open the room as soon as a message is sent through the app", async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const two = await listen(s.base, "/api/events", s.two);
      await waitFor(() => two.text.includes("retry:"), "Stream never opened");
      await vi.advanceTimersByTimeAsync(0);
      await waitFor(() => notices(two) === 1, "Initial notice never arrived");
      const sent = await fetch(`${s.base}/api/groups/shared/messages`, {
        method: "POST",
        headers: { ...s.one, "content-type": "application/json" },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          text: "Bring the brisket",
          threadId: "main",
        }),
      });
      expect(sent.status).toBe(200);
      await vi.advanceTimersByTimeAsync(GROUP_CATALOG_WRITE_FLOOR_MS);
      await waitFor(() => notices(two) === 2, "Write notice never arrived");
      await two.close();
    } finally {
      vi.useRealTimers();
      await s.app.close();
    }
  });
});
