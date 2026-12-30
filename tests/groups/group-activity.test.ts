import { describe, expect, it } from "vitest";
import { activityAction } from "../../src/shared/activity-sentence";
import {
  assignmentText,
  groupStatus,
  memberActivity,
  scheduledPost,
} from "../../src/shared/group-activity";
import {
  routineRoomChoices,
  type GroupDriverStatus,
  type GroupEvent,
  type GroupPage,
  type GroupRoom,
} from "../../src/shared/collaboration";
import { GroupLatestCache, previewOf } from "../../src/server/group-latest";
import { redactRooms, roomLeaks } from "../../src/server/collaboration";

it("names a routine's post in a room by its routine, never as a household member", () => {
  const post = (actor: Record<string, string>, extra: Partial<GroupEvent> = {}) => ({
    event_id: "p",
    seq: 1,
    kind: "message.user",
    created_at: 0,
    actor: { kind: "user", ...actor } as GroupEvent["actor"],
    payload: { text: "Gate is shut" },
    ...extra,
  });
  expect(
    scheduledPost(post({ id: "cron:job-1", display_name: "[bot:ranch] Morning brief" })),
  ).toEqual({ name: "Morning brief", failed: false });
  expect(scheduledPost(post({ id: "cron-notice:job-1", display_name: "Morning brief" }))).toEqual({
    name: "Morning brief",
    failed: true,
  });
  expect(scheduledPost(post({ id: "cron:job-1" }))).toEqual({ name: "Routine", failed: false });
  // A person's message keeps its sender, whatever its actor says.
  expect(
    scheduledPost(post({ id: "cron:job-1" }, { sender: { id: "one", name: "Nicolas" } })),
  ).toBeNull();
  expect(scheduledPost(post({ id: "desktop" }))).toBeNull();
  const room = { room_id: "r", name: "R", members: [] };
  expect(
    previewOf(
      post({ id: "cron:job-1", display_name: "[bot:ranch] Morning brief" }),
      room,
      "one",
      () => undefined,
    ).author,
  ).toBe("Morning brief");
  expect(previewOf(post({ id: "desktop" }), room, "one", () => undefined).author).toBe(
    "Household member",
  );
});

it("finds who could read a routine post that cannot see its assistant", () => {
  const room = (profiles: string[]) => ({
    room_id: "r",
    name: "R",
    members: profiles.map((profile) => ({ member_id: profile, profile, handle: profile })),
  });
  const people: Record<string, { shared?: boolean; ownerId?: string }> = {
    open: { shared: true },
    mine: { shared: false, ownerId: "one" },
    theirs: { shared: false, ownerId: "two" },
    old: { shared: false },
  };
  const of = (id: string) => people[id] ?? {};
  expect(roomLeaks(of("open"), room(["open", "theirs"]), of)).toBe(false);
  expect(roomLeaks(of("mine"), room(["open", "old"]), of)).toBe(true);
  expect(roomLeaks(of("mine"), room(["open", "mine"]), of)).toBe(false);
  // Someone else's personal assistant in the room lets its owner in, who cannot see "mine".
  expect(roomLeaks(of("mine"), room(["open", "theirs"]), of)).toBe(true);
  // An error naming any room someone cannot open is replaced whole, since the server repeats the profile elsewhere.
  expect(
    redactRooms("room:a: no live Group Chat with that id on this machine", new Set(["a"])),
  ).toBe("room:a: no live Group Chat with that id on this machine");
  expect(redactRooms("room:a: gone; room:b@x failed", new Set(["a"]))).toBe(
    "Couldn't post in a group chat you can't open.",
  );
  expect(redactRooms("room:a:b failed", new Set(["a"]))).toBe(
    "Couldn't post in a group chat you can't open.",
  );
  expect(redactRooms("room:a: gone", undefined)).toBe(
    "Couldn't post in a group chat you can't open.",
  );
});

const members = [
  { member_id: "ranch", profile: "ranch", handle: "ranch", display_name: "Ranch hand" },
  { member_id: "planner", profile: "planner", handle: "planner", display_name: "Planner" },
  { member_id: "cook", profile: "cook", handle: "cook" },
];
const driver = (
  member_activity: GroupDriverStatus["member_activity"],
  max_rounds: number | null = 3,
): GroupDriverStatus => ({
  running: true,
  working: !!member_activity?.length,
  blocked: false,
  pending_actions: [],
  ...(member_activity !== undefined ? { member_activity } : {}),
  max_rounds,
});

it("says who is working in Simple and adds the tool and round in Advanced", () => {
  const status = driver([
    {
      member_id: "planner",
      status: "running",
      round_index: 1,
      tool: "web_search",
      started_at: 1,
      progress_at: 2,
    },
    { member_id: "cook", status: "queued", round_index: 1 },
  ]);
  expect(memberActivity(status, members, false)).toEqual([
    { memberId: "planner", sentence: "Planner is working..." },
    { memberId: "cook", sentence: "cook is waiting to start..." },
  ]);
  expect(memberActivity(status, members, true)).toEqual([
    { memberId: "planner", sentence: "Planner is using web_search...", round: "Round 2 of 3" },
    { memberId: "cook", sentence: "cook is waiting to start...", round: "Round 2 of 3" },
  ]);
});

it("gives each assistant one line, from its running turn, and words missing details plainly", () => {
  const status = driver(
    [
      { member_id: "ranch", status: "queued", round_index: 2 },
      { member_id: "ranch", status: "running", round_index: 1, tool: "  " },
      { member_id: "planner", status: "stopping", round_index: 0, tool: "terminal" },
      { member_id: "gone", status: "running" },
    ],
    null,
  );
  expect(memberActivity(status, members, true)).toEqual([
    { memberId: "ranch", sentence: "Ranch hand is working...", round: "Round 2" },
    { memberId: "planner", sentence: "Planner is stopping...", round: "Round 1" },
    { memberId: "gone", sentence: "gone is working..." },
  ]);
  expect(memberActivity(undefined, members, true)).toEqual([]);
});

it("keeps the single-assistant working sentence for every state", () => {
  expect(activityAction("working", "Using terminal.")).toBe("using terminal");
  expect(activityAction("working", "Using terminal", { connectionLost: true })).toBe(
    "reconnecting",
  );
  expect(activityAction("thinking", "Using terminal")).toBe("thinking");
  expect(activityAction("idle", undefined, { offline: true })).toBe("offline");
});

it("words the composer hint for attention, a room working between turns and a lead", () => {
  expect(groupStatus({ ...driver([]), blocked: true }, undefined, members)).toBe(
    "Discussion needs attention.",
  );
  // A working room with no member's turn under way says only that it is working.
  expect(
    groupStatus(
      { running: true, working: true, blocked: false, pending_actions: [] },
      undefined,
      members,
    ),
  ).toBe("Assistants are discussing…");
  expect(groupStatus(driver([{ member_id: "ranch", status: "running" }]), undefined, members)).toBe(
    "Type @ to address one assistant.",
  );
  const lead = { purpose: "", notes: "", routing: "lead" as const, lead_member_id: "planner" };
  expect(groupStatus(undefined, lead, members)).toBe(
    "Type @ to address one assistant. Otherwise Planner picks who answers.",
  );
  expect(groupStatus(undefined, { ...lead, routing: "everyone" }, members)).toBe(
    "Type @ to address one assistant.",
  );
});

it("words the lead's hand-offs and ignores other events", () => {
  const event = (payload: Record<string, unknown>, kind = "room.assignment") =>
    ({
      event_id: "e",
      seq: 1,
      kind,
      created_at: 0,
      actor: { kind: "gateway", id: "g" },
      payload,
    }) as GroupEvent;
  expect(
    assignmentText(event({ lead_member_id: "planner", member_ids: ["ranch", "cook"] }), members),
  ).toBe("Planner gave this to Ranch hand and cook.");
  expect(
    assignmentText(
      event({ lead_member_id: "planner", member_ids: ["planner"], fallback: true }),
      members,
    ),
  ).toBe("Planner took this one.");
  expect(
    assignmentText(event({ lead_member_id: "planner", member_ids: ["planner", "ranch"] }), members),
  ).toBe("Planner is answering this with Ranch hand.");
  expect(assignmentText(event({ lead_member_id: "planner", member_ids: [] }), members)).toBeNull();
  expect(assignmentText(event({ text: "Hi" }, "message.user"), members)).toBeNull();
});

it("offers a personal assistant's routine only rooms its owner alone can open", () => {
  const room = (room_id: string, profiles: string[]) => ({
    room_id,
    name: room_id,
    members: profiles.map((profile) => ({ member_id: profile, profile, handle: profile })),
  });
  const catalog = {
    supported: true,
    canSend: true,
    routineDelivery: true,
    rooms: [room("open", ["ranch", "planner"]), room("mine", ["ranch", "diary"])],
  };
  const bots = [
    { id: "ranch", shared: true },
    { id: "planner", shared: true },
    { id: "diary", shared: false, ownerId: "one" },
  ];
  expect(routineRoomChoices(catalog, bots[0], bots).map((row) => row.room_id)).toEqual([
    "open",
    "mine",
  ]);
  expect(routineRoomChoices(catalog, bots[2], bots).map((row) => row.room_id)).toEqual(["mine"]);
  expect(routineRoomChoices({ ...catalog, routineDelivery: false }, bots[0], bots)).toEqual([]);
});

it("previews a room's newest message as plain words, keeping a code-only message readable", () => {
  const room = { room_id: "r", name: "R", members: [] };
  const said = (text: string) =>
    ({
      event_id: "p",
      seq: 1,
      kind: "message.user",
      created_at: 0,
      actor: { kind: "user", id: "two" },
      sender: { id: "two", name: "Kim" },
      payload: { text },
    }) as GroupEvent;
  expect(
    previewOf(said("## Plan\n**Test** recurring follow-through"), room, "one", () => undefined)
      .text,
  ).toBe("Plan Test recurring follow-through");
  expect(previewOf(said("```\nls\n```"), room, "one", () => undefined).text).toBe("ls");
});

it("cuts a long preview at the limit without splitting a character", () => {
  const room = { room_id: "r", name: "R", members: [] };
  const said = (text: string) =>
    ({
      event_id: "p",
      seq: 1,
      kind: "message.user",
      created_at: 0,
      actor: { kind: "user", id: "two" },
      sender: { id: "two", name: "Kim" },
      payload: { text },
    }) as GroupEvent;
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  // 159 units are kept before the ellipsis. An emoji whose pair would end at 160 goes whole, and so does a flag or a family.
  for (const [unit, kept] of [
    ["😀", 79],
    ["🇹🇷", 39],
    ["👨‍👩‍👧‍👦", 14],
    ["今日は晴れです", 159 / 7],
  ] as const) {
    const preview = previewOf(said(unit.repeat(100)), room, "one", () => undefined).text;
    expect(preview).not.toMatch(lone);
    expect(preview.endsWith("…")).toBe(true);
    // Chinese has no unit boundary to fall on, so it keeps the 159 characters; the others the whole units that fit.
    expect(preview.slice(0, -1)).toBe(
      unit.length === 7 ? unit.repeat(22) + unit.slice(0, 5) : unit.repeat(kept),
    );
  }
  expect(previewOf(said("Short words"), room, "one", () => undefined).text).toBe("Short words");
});

describe("GroupLatestCache", () => {
  const room = (id: string, seq: number): GroupRoom => ({
    room_id: id,
    name: id,
    latest_seq: seq,
    members: [],
  });
  const page = (id: string, seq: number): GroupPage =>
    ({
      events: [
        {
          event_id: `${id}-${seq}`,
          seq,
          kind: "message.member",
          created_at: 1,
          actor: { kind: "member", id: "m" },
          payload: { text: id },
        },
      ],
    }) as unknown as GroupPage;

  it("keeps a room another viewer can't see, so their polls don't reread it", async () => {
    const reads: string[] = [];
    const cache = new GroupLatestCache(async (roomId, since) => {
      reads.push(roomId);
      return page(roomId, since + 1);
    });
    const mine = room("mine", 3),
      shared = room("shared", 2),
      catalog = [mine, shared];
    await cache.refresh([mine, shared], catalog);
    // Someone who can't see "mine" polls, then the owner polls again with nothing new.
    await cache.refresh([shared], catalog);
    await cache.refresh([mine, shared], catalog);
    expect(reads.sort()).toEqual(["mine", "shared"]);
    expect(cache.latest("mine")).toBeDefined();
  });

  it("forgets a room once the runtime no longer lists it", async () => {
    const cache = new GroupLatestCache(async (roomId, since) => page(roomId, since + 1));
    await cache.refresh([room("gone", 1)]);
    await cache.refresh([], []);
    expect(cache.latest("gone")).toBeUndefined();
  });
});
