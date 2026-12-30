import { apiRoute } from "./api-route.js";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { signedIn } from "./auth.js";
import type { Routine, Runtime } from "../shared/types.js";
import {
  GROUP_LIMITS,
  GROUP_NOTES_MAX_BYTES,
  GROUP_PURPOSE_MAX,
  isReservedGroupHandle,
  groupAudience,
  sameGroupMembers,
  type GroupRosterReview,
  type GroupRosterSnapshot,
  type GroupCatalog,
  type GroupEvent,
  type GroupMember,
  type GroupPage,
  type GroupRequest,
  type FailedRoom,
  type GroupRoom,
  type GroupState,
} from "../shared/collaboration.js";
import type { Store } from "./store.js";
import {
  assistantNotFoundError,
  redactAgents,
  Roster,
  seenOn,
  visible,
  visibleBots,
} from "./bot-access.js";
import { mapLimit } from "./concurrency.js";
import { httpError } from "./http-error.js";
import { id } from "./schemas.js";
import {
  routineRun,
  runTime,
  type RoutineRun,
  type RoutineRunPage,
} from "../shared/routine-runs.js";
import { GroupLatestCache, previewOf } from "./group-latest.js";
import type { CatalogRead } from "./group-catalog-watch.js";

/** How long one read of an assistant's runs serves every viewer. */
export const RUNS_CACHE_MS = 5_000;
const uuid = z.uuid();

export type Presentation = { shared?: boolean; ownerId?: string };

/**
 * Who can see each current assistant, as every group route decides it: the app's record over what
 * the runtime reports. Undefined for an ID that is no assistant now, such as a deleted one.
 */
export async function presentations(runtime: Pick<Runtime, "listBots">, store: Store) {
  const roster = await runtime.listBots();
  const bots = new Map(roster.map((bot) => [bot.id, bot]));
  return (botId: string): Presentation | undefined => {
    const bot = bots.get(botId);
    if (!bot) return undefined;
    return {
      shared: bot.shared,
      ...(bot.ownerId !== undefined ? { ownerId: bot.ownerId } : {}),
      ...store.presentations.presentation(botId),
    };
  };
}

/**
 * Whether a routine of an assistant with this sharing would show its results to someone who cannot see
 * that assistant, by posting in this room.
 */
export function roomLeaks(
  bot: Presentation | undefined,
  room: GroupRoom,
  presentation: (botId: string) => Presentation | undefined,
): boolean {
  if (!bot || bot.shared !== false || !bot.ownerId) return false;
  if (room.members.some((member) => member.target && member.target.kind !== "local")) return false;
  const members = room.members.map((member) => presentation(member.profile));
  if (members.some((member) => !member)) return false;
  const seen = members as Presentation[];
  const viewers = new Set<string | undefined>([
    undefined,
    ...seen.map((member) => (member.shared === false ? member.ownerId : undefined)),
  ]);
  viewers.delete(bot.ownerId);
  return [...viewers].some((viewer) => seen.every((member) => visible(member, viewer)));
}

const deliveryChains = new WeakMap<object, Promise<unknown>>();
/**
 * Runs the changes that decide who can read a routine's group chat posts one at a time: routine room
 * saves, sharing changes, main assistant changes, and creating and deleting assistants.
 */
export function serialDelivery<T>(store: Store, work: () => Promise<T>): Promise<T> {
  const previous = deliveryChains.get(store) ?? Promise.resolve();
  const next = previous.then(work, work);
  deliveryChains.set(
    store,
    next.catch(() => undefined),
  );
  return next;
}

/**
 * Refuses a change to an assistant that would let a routine post where people who cannot see its
 * assistant read it: a sharing change, or creating an assistant whose ID a room still lists from an
 * earlier one, which opens that room again.
 */
export async function assertRoutinesStayPrivate(
  runtime: Runtime,
  store: Store,
  userId: string,
  botId: string,
  next: Presentation,
) {
  if (!runtime.groupRequest) return;
  const unreadable = () =>
    httpError(
      409,
      "WildBots couldn't check which group chats this household's routines post in, so nothing changed. Try again in a moment.",
      { code: "routine_rooms_unknown" },
    );
  let current: (botId: string) => Presentation | undefined;
  let before: Presentation | undefined;
  try {
    current = await presentations(runtime, store);
    before = current(botId);
  } catch {
    throw unreadable();
  }
  if (
    before &&
    (before.shared !== false) === (next.shared !== false) &&
    before.ownerId === next.ownerId
  )
    return;
  let routines: Routine[];
  try {
    routines = (await runtime.routines()).filter((routine) => (routine.roomIds?.length ?? 0) > 0);
  } catch {
    throw unreadable();
  }
  if (!routines.length) return;
  let catalog: GroupCatalog;
  try {
    catalog = (await runtime.groupRequest({ operation: "list" })) as GroupCatalog;
  } catch {
    throw unreadable();
  }
  if (!catalog?.supported || !Array.isArray(catalog.rooms)) throw unreadable();
  const rooms = new Map(catalog.rooms.map((room) => [room.room_id, room]));
  const after = (id: string) => (id === botId ? next : current(id));
  const conflicts = routines.flatMap((routine) =>
    (routine.roomIds ?? []).flatMap((roomId) => {
      const room = rooms.get(roomId);
      return room && roomLeaks(after(routine.botId), room, after) ? [{ routine, room }] : [];
    }),
  );
  if (!conflicts.length) return;
  const sees = (id: string) => {
    const bot = current(id);
    return !!bot && visible(bot, userId);
  };
  const named = conflicts.map(({ routine, room }) => {
    const routineName = sees(routine.botId) ? `"${routine.name}"` : "another member's routine";
    const roomName = room.members.every((member) => sees(member.profile))
      ? `"${room.name}"`
      : "a group chat";
    return `${routineName} posts in ${roomName}`;
  });
  throw httpError(
    409,
    `This would let people who can't see an assistant read its routine results: ${[...new Set(named)].join("; ")}. Remove those group chats from the routines, then try again.`,
    { code: "routine_rooms" },
  );
}

function rosterChanged() {
  return httpError(
    409,
    "This group's assistants or audience changed. Reopen settings and review the group again.",
    { code: "group_roster_changed" },
  );
}

/**
 * Refuses a group room membership change that would expose any private assistant's routines
 * delivering into that room to another household member.
 */
async function assertRosterUpdateAllowed(
  runtime: Runtime,
  store: Store,
  userId: string,
  roomId: string,
  currentRoom: GroupRoom,
  nextRoom: GroupRoom,
  review?: GroupRosterReview,
) {
  const unreadable = () =>
    httpError(
      409,
      "WildBots couldn't check which routines post in this group chat, so nothing changed. Try again in a moment.",
      { code: "routine_rooms_unknown" },
    );
  let current: (botId: string) => Presentation | undefined;
  try {
    current = await presentations(runtime, store);
  } catch {
    throw unreadable();
  }
  const currentIds = currentRoom.members.map((member) => member.profile);
  const proposedIds = nextRoom.members.map((member) => member.profile);
  const before = groupAudience(currentIds, current);
  const after = groupAudience(proposedIds, current);
  const sharing = before === "private" && after === "household";
  if (
    !before ||
    !after ||
    (review &&
      (!sameGroupMembers(currentIds, review.currentBotIds) ||
        !sameGroupMembers(proposedIds, review.proposedBotIds) ||
        review.currentAudience !== before ||
        review.proposedAudience !== after ||
        (review.shareConversation && !sharing)))
  ) {
    throw rosterChanged();
  }
  // Preserve the routine check whenever any personal assistant leaves, even if others remain.
  if (
    !sharing &&
    !currentIds.some((id) => !proposedIds.includes(id) && current(id)?.shared === false)
  )
    return;
  let routines: Routine[];
  try {
    routines = (await runtime.routines()).filter((routine) => routine.roomIds?.includes(roomId));
  } catch {
    throw unreadable();
  }
  const conflicts = routines.filter((routine) =>
    roomLeaks(current(routine.botId), nextRoom, current),
  );
  if (!conflicts.length) {
    if (sharing && !review?.shareConversation) {
      throw httpError(
        409,
        "Confirm sharing earlier messages and notes with your household before saving.",
        { code: "group_sharing_required" },
      );
    }
    return;
  }
  const sees = (id: string) => {
    const bot = current(id);
    return !!bot && visible(bot, userId);
  };
  const named = conflicts.map((routine) =>
    sees(routine.botId) ? `"${routine.name}"` : "another member's routine",
  );
  throw httpError(
    409,
    `This would let people who can't see an assistant read its routine results: ${[...new Set(named)].join("; ")}. Remove this group chat from those routines, then try again.`,
    { code: "routine_rooms" },
  );
}

const roomToken = /room:([A-Za-z0-9][A-Za-z0-9._:-]*)(@[A-Za-z0-9_-]+)?/gi;
export const hiddenRoomError = "Couldn't post in a group chat you can't open.";
export function redactRooms(text: string, open: ReadonlySet<string> | undefined): string {
  const hidden = [...text.matchAll(roomToken)].some(
    ([, id]) => id === undefined || !open?.has(id.replace(/:+$/, "")),
  );
  return hidden ? hiddenRoomError : text;
}
export const mentionsRoom = (text: unknown) => typeof text === "string" && /room:/i.test(text);

/** Whether a room has only local assistants this person may see, as every group route requires. */
export function roomAccessible(room: GroupRoom, visible: (profile: string) => boolean) {
  return (
    room.members?.length >= GROUP_LIMITS.minMembers &&
    room.members.every(
      // A remote member is never a local assistant, so its profile is not looked up.
      (member) => (!member.target || member.target.kind === "local") && visible(member.profile),
    )
  );
}

/**
 * The group chats one person can open, by ID, and whether routines can post in them on this runtime. `all`
 * is every room the runtime lists and `assistants` every current assistant, for checking rooms they cannot see.
 */
export async function openableRooms(
  runtime: Pick<Runtime, "groupRequest" | "listBots">,
  store: Store,
  userId: string,
) {
  const catalog = runtime.groupRequest
    ? ((await runtime.groupRequest({ operation: "list" })) as GroupCatalog)
    : undefined;
  if (!catalog?.supported)
    return {
      supported: false,
      rooms: new Map<string, GroupRoom>(),
      all: new Map<string, GroupRoom>(),
      presentation: () => undefined,
      routineDelivery: false,
    };
  const presentation = await presentations(runtime, store);
  const allowed = (profile: string) => {
    const bot = presentation(profile);
    return !!bot && visible(bot, userId);
  };
  return {
    rooms: new Map(
      catalog.rooms
        .filter((room) => roomAccessible(room, allowed))
        .map((room) => [room.room_id, room]),
    ),
    all: new Map(catalog.rooms.map((room) => [room.room_id, room])),
    presentation,
    routineDelivery: catalog.routineDelivery === true,
    supported: true,
  };
}

/** One person's view of routine and run errors: none that name a room they cannot open or an assistant they cannot see. */
export async function errorRedactor(
  runtime: Pick<Runtime, "groupRequest" | "listBots">,
  store: Store,
  roster: Roster,
  userId: string,
  names: boolean,
) {
  const rooms = names
    ? await openableRooms(runtime, store, userId).then(
        (open) => new Set(open.rooms.keys()),
        () => undefined,
      )
    : undefined;
  const agents = await redactAgents(store, roster, userId);
  return { rooms, text: (text: string) => agents.text(names ? redactRooms(text, rooms) : text) };
}

/**
 * A routine as one person sees it: only the group chats it posts in that they can open, and errors that
 * name no room they cannot open and no assistant they cannot see. The runtime is asked only when a routine posts
 * in a room or an error names one. If it cannot answer, those routines leave `roomIds` out, which clients
 * read as unknown: they neither show nor send rooms for it, so a save cannot drop one. Errors that name a
 * room are then replaced.
 */
export async function routinesFor<T extends Routine>(
  runtime: Pick<Runtime, "groupRequest" | "listBots">,
  store: Store,
  roster: Roster,
  userId: string,
  routines: T[],
): Promise<T[]> {
  const touches = (routine: Routine) =>
    !!routine.roomIds?.length ||
    mentionsRoom(routine.lastError) ||
    mentionsRoom(routine.lastDeliveryError);
  const errs = (routine: Routine) =>
    routine.lastError !== undefined || routine.lastDeliveryError !== undefined;
  if (!routines.some((routine) => touches(routine) || errs(routine))) return routines;
  const redact = await errorRedactor(runtime, store, roster, userId, routines.some(touches));
  return routines.map((routine) => {
    if (!touches(routine) && !errs(routine)) return routine;
    const { roomIds, ...rest } = routine;
    const errors = {
      ...(routine.lastError !== undefined ? { lastError: redact.text(routine.lastError) } : {}),
      ...(routine.lastDeliveryError !== undefined
        ? { lastDeliveryError: redact.text(routine.lastDeliveryError) }
        : {}),
    };
    if (!roomIds) return { ...routine, ...errors };
    return (
      redact.rooms
        ? { ...rest, ...errors, roomIds: roomIds.filter((id) => redact.rooms!.has(id)) }
        : { ...rest, ...errors }
    ) as T;
  });
}

/**
 * Refuses to let a routine deliver while any group chat it posts in could be opened by someone who cannot
 * see its assistant. Call it inside `serialDelivery` before anything that makes the routine deliver.
 */
export async function assertDeliveryPrivate(
  runtime: Pick<Runtime, "groupRequest" | "listBots">,
  store: Store,
  botId: string,
  roomIds: string[] | undefined,
) {
  const unknown = () =>
    httpError(
      409,
      "WildBots couldn't read or check the group chats this routine posts in, so it stays as it was. Try again in a moment.",
      { code: "routine_rooms_unknown" },
    );
  assertMainOwnChat(store, botId, roomIds);
  if (!roomIds) throw unknown();
  if (!roomIds.length) return;
  if (!runtime.groupRequest) throw unknown();
  let open: Awaited<ReturnType<typeof openableRooms>>;
  try {
    open = await openableRooms(runtime, store, "");
  } catch {
    throw unknown();
  }
  if (!open.supported) throw unknown();
  const bot = open.presentation(botId);
  if (
    roomIds.some((roomId) => {
      const room = open.all.get(roomId);
      return !!room && roomLeaks(bot, room, open.presentation);
    })
  )
    throw httpError(
      409,
      "This routine posts in a group chat that people who can't see its assistant could open, so it can't run. Pause it, or have someone who can open that group chat remove it from the routine.",
      { code: "routine_rooms" },
    );
}

/** Whether a routine delivers only to its own assistant's chat (no group rooms). */
export function ownChatOnly(roomIds: string[] | undefined) {
  return !roomIds?.length;
}

/**
 * A main assistant's routines deliver only to its own chat: never a group chat.
 */
export const isMainAssistant = (store: Store, botId: string) =>
  store.accounts
    .users()
    .some((user) => store.personalState.preferences(user.id).mainBotId === botId);
export function assertMainOwnChat(store: Store, botId: string, roomIds: string[] | undefined) {
  if (!isMainAssistant(store, botId)) return;
  if (!ownChatOnly(roomIds))
    throw httpError(
      409,
      "A main assistant's routines post only in its own chat. Change where this routine delivers.",
      { code: "routine_chats" },
    );
}

/** Routine run errors as one person sees them, by the same rules as `routinesFor`. */
async function runErrorsFor<T extends { error?: string }>(
  runtime: Pick<Runtime, "groupRequest" | "listBots">,
  store: Store,
  roster: Roster,
  userId: string,
  rows: T[],
): Promise<T[]> {
  if (!rows.some((row) => row.error !== undefined)) return rows;
  const redact = await errorRedactor(
    runtime,
    store,
    roster,
    userId,
    rows.some((row) => mentionsRoom(row.error)),
  );
  return rows.map((row) =>
    row.error !== undefined ? { ...row, error: redact.text(row.error) } : row,
  );
}

/**
 * The group chats a saved routine will post in: those this person chose, which they must be able to open,
 * plus any it already posts in that they cannot see. `current` is the routine's rooms as the runtime has them
 * now, read in this turn of `serialDelivery`, so an earlier save or sharing change in the queue is never
 * undone. Every room in the result is checked against the current sharing, including the ones kept
 * unseen, by `assertDeliveryPrivate` before the save. Undefined when nothing changes.
 */
export async function routineRooms(
  runtime: Pick<Runtime, "groupRequest" | "listBots">,
  store: Store,
  userId: string,
  input: { botId: string; roomIds?: string[] },
  current?: string[],
): Promise<string[] | undefined> {
  if (input.roomIds === undefined) return undefined;
  const chosen = [...new Set(input.roomIds)];
  const open = await openableRooms(runtime, store, userId).catch((error) => {
    if (chosen.length) throw error;
    return {
      supported: false,
      rooms: new Map<string, GroupRoom>(),
      all: new Map<string, GroupRoom>(),
      presentation: (): Presentation | undefined => undefined,
      routineDelivery: false,
    };
  });
  if (chosen.length && !open.routineDelivery)
    throw httpError(409, "This WildBots runtime cannot post routine results in group chats.");
  if (chosen.some((roomId) => !open.rooms.has(roomId)))
    throw httpError(400, "Choose group chats you can open.");
  // The same rule a sharing change checks again: nobody who cannot see the assistant may open the room.
  const presentation = open.presentation;
  const bot = presentation(input.botId);
  if (chosen.some((roomId) => roomLeaks(bot, open.rooms.get(roomId)!, presentation)))
    throw httpError(
      400,
      "Choose a group chat with one of your personal assistants, so only you see these results.",
      { code: "private_recipients" },
    );
  // Rooms it already posts in keep their place; newly chosen ones follow.
  const before = current ?? [];
  const rooms = [
    ...before.filter((roomId) => !open.rooms.has(roomId) || chosen.includes(roomId)),
    ...chosen.filter((roomId) => !before.includes(roomId)),
  ];
  return current && JSON.stringify(rooms) === JSON.stringify(current) ? undefined : rooms;
}

export async function installCollaborationRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  store: Store,
  roster = new Roster(runtime),
) {
  // A group with someone else's private assistant does not exist for this person: its
  // other assistants' replies would quote and answer the private one.
  const bots = (userId: string) => visibleBots(runtime, store, userId);
  // Who this person sees, by a roster that may lack a failed runtime's assistants (see `seenOn`).
  const sees = async (userId: string) => seenOn(await runtime.listBots(), store, userId);
  async function profile(userId: string, botId: string) {
    if (!(await sees(userId))(botId)) throw assistantNotFoundError();
  }
  /** Names a failed room only to someone who can open it. */
  async function failedRoomsFor<T extends { failedRooms?: FailedRoom[] }>(
    userId: string,
    rows: T[],
  ): Promise<T[]> {
    if (!rows.some((row) => row.failedRooms)) return rows;
    const open = await openableRooms(runtime, store, userId)
      .then(({ rooms }) => rooms)
      .catch(() => new Map<string, GroupRoom>());
    const shown = (room: FailedRoom) =>
      open.has(room.id) ? room : { id: "", name: "a group chat" };
    return rows.map((row) =>
      row.failedRooms ? { ...row, failedRooms: row.failedRooms.map(shown) } : row,
    );
  }
  apiRoute(app, "GET /bots/:botId/routines/:routineId/results", {}, async (req) => {
    const p = z.object({ botId: id, routineId: id }).parse(req.params);
    await profile(signedIn(req).id, p.botId);
    if (!runtime.routineResults)
      throw httpError(409, "Routine history is unavailable on this WildBots runtime.");
    return runErrorsFor(
      runtime,
      store,
      roster,
      signedIn(req).id,
      await failedRoomsFor(signedIn(req).id, await runtime.routineResults(p.botId, p.routineId)),
    );
  });
  // Keep one read per assistant across viewers and polls. A broader window covers a narrower
  // request, but paging back past the cached start needs a new read. Access and redaction stay per request.
  const runReads = new Map<string, { at: number; from: number; value: Promise<RoutineRunPage> }>();
  function assistantRuns(botId: string, sinceMs?: number) {
    const from = sinceMs ?? -Infinity;
    const cached = runReads.get(botId);
    if (cached && cached.from <= from && Date.now() - cached.at < RUNS_CACHE_MS)
      return cached.value;
    const value = (async () => {
      const routines = (await runtime.routines(botId)).filter((routine) => routine.botId === botId);
      const runs: RoutineRun[] = [],
        unavailable: string[] = [];
      await mapLimit(routines, 4, async (routine) => {
        try {
          const results = await runtime.routineResults!(botId, routine.id, sinceMs);
          for (const result of results) runs.push(routineRun(routine, result));
        } catch {
          unavailable.push(routine.id);
        }
      });
      return {
        runs: runs
          .filter((run) => !Number.isNaN(runTime(run)))
          .sort((a, b) => runTime(a) - runTime(b)),
        unavailable,
      };
    })();
    runReads.set(botId, { at: Date.now(), from, value });
    value.catch(() => {
      if (runReads.get(botId)?.value === value) runReads.delete(botId);
    });
    return value;
  }
  apiRoute(app, "GET /bots/:botId/routine-runs", {}, async (req) => {
    const { botId } = z.object({ botId: id }).parse(req.params);
    const { since } = z
      .object({ since: z.iso.datetime({ offset: true }).optional() })
      .strict()
      .parse(req.query);
    await profile(signedIn(req).id, botId);
    if (!runtime.routineResults)
      throw httpError(409, "Routine history is unavailable on this WildBots runtime.");
    const sinceMs = since ? Date.parse(since) : undefined;
    const page = await assistantRuns(botId, sinceMs);
    const from = sinceMs ?? -Infinity;
    // A check-in that found something is its own message in the chat, and one that found nothing says
    // nothing, so only a check-in that went wrong shows as a run card.
    const checkIn = (run: RoutineRun) =>
      store.checkIns.isCheckIn(botId, run.routineId) &&
      run.status !== "failed" &&
      !run.deliveryFailed;
    const redact = await redactAgents(store, roster, signedIn(req).id);
    return {
      unavailable: page.unavailable,
      runs: await runErrorsFor(
        runtime,
        store,
        roster,
        signedIn(req).id,
        (await failedRoomsFor(signedIn(req).id, page.runs))
          .filter((run) => runTime(run) >= from && !checkIn(run))
          .map((run) => {
            const { preview, error, ...rest } = run;
            return {
              ...rest,
              ...(preview !== undefined ? { preview: redact.text(preview) } : {}),
              ...(error !== undefined ? { error: redact.text(error) } : {}),
            };
          }),
      ),
    };
  });
  apiRoute(app, "GET /bots/:botId/routines/:routineId/results/:resultId", {}, async (req) => {
    const p = z.object({ botId: id, routineId: id, resultId: id }).parse(req.params);
    await profile(signedIn(req).id, p.botId);
    if (!runtime.routineOutput)
      throw httpError(409, "Routine output is unavailable on this WildBots runtime.");
    const output = await runtime.routineOutput(p.botId, p.routineId, p.resultId);
    const redact = await redactAgents(store, roster, signedIn(req).id);
    return { ...output, messages: output.messages.map(redact.message) };
  });
  async function request(input: GroupRequest) {
    if (!runtime.groupRequest)
      throw httpError(409, "Hosted group chats are unavailable on this WildBots runtime.");
    return runtime.groupRequest(input);
  }
  async function room(userId: string, roomId: string, expected?: GroupRosterSnapshot) {
    const current = await presentations(runtime, store);
    const allowed = (id: string) => {
      const bot = current(id);
      return !!bot && visible(bot, userId);
    };
    const state = (await request({ operation: "state", roomId })) as GroupState;
    if (!roomAccessible(state.room, allowed)) throw httpError(404, "Group chat not found");
    if (expected) {
      const ids = state.room.members.map((member) => member.profile);
      if (
        !sameGroupMembers(ids, expected.botIds) ||
        groupAudience(ids, current) !== expected.audience
      )
        throw rosterChanged();
    }
    return state;
  }
  // Labels each human message with the household member who sent it here, when one is on record.
  function attributed(roomId: string, page: GroupPage): GroupPage {
    if (!Array.isArray(page.events)) return page;
    const senders = store.submissions.groupSenders(
      roomId,
      page.events.filter((event) => event.kind === "message.user").map((event) => event.event_id),
    );
    return {
      ...page,
      events: page.events.map((event) => {
        const user =
          event.kind === "message.user"
            ? store.accounts.getUser(senders.get(event.event_id) ?? "")
            : undefined;
        return user ? { ...event, sender: { id: user.id, name: user.name } } : event;
      }),
    };
  }
  // Home previews each room's newest message. One cache serves everyone, since the log is the same; only the author wording is per viewer.
  const latest = new GroupLatestCache(
    (roomId, since) => request({ operation: "log", roomId, since }) as Promise<GroupPage>,
  );
  // One person's catalog: the rooms they may open, each with its newest message worded for them.
  function present(userId: string, value: GroupCatalog, rooms: GroupRoom[]): GroupCatalog {
    return {
      ...value,
      rooms: rooms.map((room) => {
        const event = latest.latest(room.room_id);
        if (!event) return room;
        const senders =
          event.kind === "message.user"
            ? store.submissions.groupSenders(room.room_id, [event.event_id])
            : new Map<string, string>();
        const sender = senders.get(event.event_id);
        return {
          ...room,
          latest: previewOf(
            sender
              ? {
                  ...event,
                  sender: { id: sender, name: store.accounts.getUser(sender)?.name ?? "" },
                }
              : event,
            room,
            userId,
            (other) => store.accounts.getUser(other)?.name,
          ),
        };
      }),
    };
  }
  apiRoute(app, "GET /groups", {}, async (req) => {
    if (!runtime.groupRequest)
      return {
        supported: false,
        canSend: false,
        rooms: [],
        reason: "Hosted group chats are unavailable on this WildBots runtime.",
      } satisfies GroupCatalog;
    const userId = signedIn(req).id;
    const allowed = await sees(userId);
    const value = (await request({ operation: "list" })) as GroupCatalog;
    const rooms = value.rooms.filter((room) => roomAccessible(room, allowed));
    await latest.refresh(rooms, value.rooms);
    return present(userId, value, rooms);
  });
  /**
   * One read of the roster and the room catalog for everyone watching, for the household stream's
   * `groups` notice. It answers what home shows of each person's `GET /api/groups`: everything but
   * each room's `latest_seq`, which also moves for driver notices that change no row.
   */
  const catalogRead: CatalogRead | undefined = runtime.groupRequest
    ? async (userIds) => {
        const [roster, value] = await Promise.all([
          runtime.listBots(),
          request({ operation: "list" }) as Promise<GroupCatalog>,
        ]);
        const roomsFor = (userId: string) => {
          const allowed = seenOn(roster, store, userId);
          return value.rooms.filter((room) => roomAccessible(room, allowed));
        };
        await latest.refresh(
          [...new Map(userIds.flatMap(roomsFor).map((room) => [room.room_id, room])).values()],
          value.rooms,
        );
        return (userId) => {
          const catalog = present(userId, value, roomsFor(userId));
          return JSON.stringify({
            ...catalog,
            rooms: catalog.rooms.map(({ latest_seq: _, ...room }) => room),
          });
        };
      }
    : undefined;
  async function resolveGroupMembers(
    userId: string,
    botIds: string[],
    missingBotError: () => Error,
  ): Promise<GroupMember[]> {
    const allowed = await bots(userId);
    return botIds.map((botId) => {
      if (isReservedGroupHandle(botId))
        throw httpError(400, "Choose local assistants with unique, non-reserved handles.");
      const bot = allowed.find((entry) => entry.id === botId);
      if (!bot) throw missingBotError();
      return { member_id: bot.id, profile: bot.id, handle: bot.id, display_name: bot.name };
    });
  }
  apiRoute(
    app,
    "POST /groups",
    {
      body: z
        .object({
          requestId: uuid,
          name: z.string().trim().min(1).max(GROUP_LIMITS.maxName),
          botIds: z
            .array(id)
            .min(GROUP_LIMITS.minMembers)
            .max(GROUP_LIMITS.maxMembers)
            .refine((ids) => new Set(ids).size === ids.length),
        })
        .strict(),
    },
    async (req, body) => {
      const members = await resolveGroupMembers(signedIn(req).id, body.botIds, () =>
        httpError(400, "Choose local assistants with unique, non-reserved handles."),
      );
      return request({
        operation: "create",
        roomId: body.requestId,
        name: body.name,
        members,
        actorId: signedIn(req).id,
      }) as Promise<{ room: GroupRoom }>;
    },
  );
  apiRoute(app, "GET /groups/:roomId", {}, async (req) =>
    room(signedIn(req).id, z.object({ roomId: id }).parse(req.params).roomId),
  );
  apiRoute(app, "GET /groups/:roomId/log", {}, async (req) => {
    const { roomId } = z.object({ roomId: id }).parse(req.params);
    const { since, state } = z
      .object({
        since: z.coerce.number().int().min(0).default(0),
        state: z.literal("1").optional(),
      })
      .strict()
      .parse(req.query);
    // The access check already reads the room, so `state=1` returns it too: one poll, one runtime state call.
    const current = await room(signedIn(req).id, roomId);
    const log = attributed(
      roomId,
      (await request({ operation: "log", roomId, since })) as GroupPage,
    );
    return state ? { ...log, state: current } : log;
  });
  apiRoute(
    app,
    "POST /groups/:roomId/messages",
    {
      body: z
        .object({
          requestId: uuid,
          text: z.string().trim().min(1).max(GROUP_LIMITS.maxMessage),
          threadId: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
        })
        .strict(),
    },
    async (req, body) => {
      const { roomId } = z.object({ roomId: id }).parse(req.params);
      const user = signedIn(req);
      const userId = user.id;
      await room(userId, roomId);
      // Separate household send keys without inventing a native actor or changing model text.
      const requestId = createHash("sha256")
        .update(JSON.stringify([userId, body.requestId]))
        .digest("hex");
      const sent = (await request({
        operation: "send",
        roomId,
        ...body,
        requestId,
        actorId: userId,
        actorName: user.name,
      })) as {
        accepted?: boolean;
        event?: GroupEvent;
      };
      // The runtime names the event it appended; a lost or older response leaves the message unattributed.
      if (typeof sent.event?.event_id === "string" && sent.event.kind === "message.user")
        store.submissions.attributeGroupMessage(roomId, sent.event.event_id, userId);
      return sent;
    },
  );
  apiRoute(
    app,
    "POST /groups/:roomId/stop",
    { body: z.object({ requestId: uuid }).strict() },
    async (req, { requestId }) => {
      const { roomId } = z.object({ roomId: id }).parse(req.params);
      await room(signedIn(req).id, roomId);
      return request({ operation: "stop", roomId, requestId }) as Promise<Record<string, unknown>>;
    },
  );
  const rosterIds = z
    .array(id)
    .min(GROUP_LIMITS.minMembers)
    .max(GROUP_LIMITS.maxMembers)
    .refine((ids) => new Set(ids).size === ids.length);
  const audience = z.enum(["private", "household"]);
  // Anyone who can open the room may set its purpose, shared notes and lead, as anyone may message it.
  apiRoute(
    app,
    "POST /groups/:roomId/context",
    {
      body: z
        .object({
          requestId: uuid,
          purpose: z.string().max(GROUP_PURPOSE_MAX),
          // Shared room notes are bounded by trimmed UTF-8 bytes.
          notes: z
            .string()
            .max(GROUP_NOTES_MAX_BYTES * 4)
            .refine(
              (notes) => Buffer.byteLength(notes.trim(), "utf8") <= GROUP_NOTES_MAX_BYTES,
              "Shared notes are too long. Shorten them and try again.",
            ),
          leadMemberId: id.nullable(),
          expectedRoster: z.object({ botIds: rosterIds, audience }).strict().optional(),
        })
        .strict(),
    },
    async (req, body) => {
      const { roomId } = z.object({ roomId: id }).parse(req.params);
      const userId = signedIn(req).id;
      // A second editor can share the group between opening settings and saving private notes.
      return serialDelivery(store, async () => {
        const state = await room(userId, roomId, body.expectedRoster);
        if (
          body.leadMemberId !== null &&
          !state.room.members.some((member) => member.member_id === body.leadMemberId)
        )
          throw httpError(400, "Choose a lead from this group's assistants.");
        // Like a message, one person's retry is the same save, and two people's saves never share a key.
        const requestId = `context:${createHash("sha256")
          .update(JSON.stringify([userId, body.requestId]))
          .digest("hex")}`;
        return request({
          operation: "context",
          roomId,
          requestId,
          purpose: body.purpose,
          notes: body.notes,
          routing: body.leadMemberId === null ? "everyone" : "lead",
          leadMemberId: body.leadMemberId ?? "",
        }) as Promise<Record<string, unknown>>;
      });
    },
  );
  apiRoute(
    app,
    "PATCH /groups/:roomId",
    {
      body: z
        .object({
          requestId: uuid,
          name: z.string().trim().min(1).max(GROUP_LIMITS.maxName).optional(),
          botIds: rosterIds.optional(),
          rosterReview: z
            .object({
              currentBotIds: rosterIds,
              proposedBotIds: rosterIds,
              currentAudience: audience,
              proposedAudience: audience,
              shareConversation: z.boolean(),
            })
            .strict()
            .optional(),
          maxRounds: z.number().int().min(1).max(GROUP_LIMITS.maxRounds).optional(),
        })
        .strict(),
    },
    async (req, body) => {
      const { roomId } = z.object({ roomId: id }).parse(req.params);
      const userId = signedIn(req).id;
      if (body.rosterReview && !body.botIds)
        throw httpError(400, "Include the reviewed assistants.");
      const runUpdate = async () => {
        const currentState = await room(userId, roomId);
        let members: GroupMember[] | undefined;
        if (body.botIds) {
          members = await resolveGroupMembers(userId, body.botIds, assistantNotFoundError);
          await assertRosterUpdateAllowed(
            runtime,
            store,
            userId,
            roomId,
            currentState.room,
            {
              ...currentState.room,
              members,
            },
            body.rosterReview,
          );
        }
        const requestId = `update:${createHash("sha256")
          .update(JSON.stringify([userId, body.requestId]))
          .digest("hex")}`;
        return request({
          operation: "update",
          roomId,
          requestId,
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(members !== undefined ? { members } : {}),
          ...(body.maxRounds !== undefined ? { maxRounds: body.maxRounds } : {}),
        }) as Promise<{ room: GroupRoom }>;
      };
      return body.botIds ? serialDelivery(store, runUpdate) : runUpdate();
    },
  );
  apiRoute(app, "DELETE /groups/:roomId", {}, async (req) => {
    const { roomId } = z.object({ roomId: id }).parse(req.params);
    const userId = signedIn(req).id;
    await room(userId, roomId);
    const requestId = `archive:${createHash("sha256")
      .update(JSON.stringify([userId, roomId]))
      .digest("hex")}`;
    return request({ operation: "archive", roomId, requestId }) as Promise<{ archived: true }>;
  });
  return { room, catalogRead };
}
