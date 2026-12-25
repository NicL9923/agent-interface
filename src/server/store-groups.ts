import { randomUUID } from "node:crypto";
import { GROUP_LIMITS, isReservedGroupHandle } from "../shared/collaboration.js";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import type { CredentialRecord, ManagedBotRecord } from "../shared/harness.js";
import type { FileRef } from "../shared/types.js";
import { assertGroupChatAllowed } from "./credential-policy.js";
import type { StoreDatabase } from "./store-database.js";

/**
 * Native group chats: rooms of managed bots that WildBots runs itself. People
 * post; the bots they name answer one turn at a time, and a bot can name another to hand the discussion on.
 */
export interface NativeGroupRoom {
  id: string;
  name: string;
  description: string;
  leadBotId: string;
  memberBotIds: string[];
  /** The most bot turns one person's message can start. */
  maxRounds: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
}
export type GroupSenderKind = "human" | "bot" | "system";
export interface NativeGroupMessage {
  seq: number;
  id: string;
  roomId: string;
  /** The top-level message this one replies under. Null on the room's main timeline. */
  threadId: string | null;
  senderKind: GroupSenderKind;
  senderId: string;
  senderName: string;
  text: string;
  /** Member bot IDs the text names, in the order it names them. */
  mentions: string[];
  /** Files attached to or produced by this message. */
  files?: FileRef[];
  /** The bot turn that wrote it, from 1. People and the room itself write round 0. */
  round: number;
  createdAt: number;
}
export interface NativeGroupRoomInput {
  id?: string;
  name: string;
  description?: string;
  leadBotId: string;
  memberBotIds: string[];
  maxRounds?: number;
  createdBy: string;
}
export type NativeGroupRoomPatch = Partial<
  Pick<NativeGroupRoom, "name" | "description" | "leadBotId" | "memberBotIds" | "maxRounds">
>;

/** Bot and credential records, as `ManagedBotRepository` keeps them. */
export interface GroupBotDirectory {
  getManagedBot(id: string): ManagedBotRecord | undefined;
  getCredential(id: string): CredentialRecord | undefined;
}

export const DEFAULT_MAX_ROUNDS = GROUP_LIMITS.defaultMaxRounds;
export const MAX_GROUP_ROUNDS = GROUP_LIMITS.maxRounds;
export const MAX_GROUP_MEMBERS = GROUP_LIMITS.maxMembers;
const MAX_NAME = GROUP_LIMITS.maxName;
const MAX_DESCRIPTION = GROUP_LIMITS.maxPurpose;

type RoomRow = {
  id: string;
  name: string;
  description: string;
  lead_bot_id: string;
  member_bot_ids_json: string;
  max_rounds: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
};
type MessageRow = {
  seq: number;
  id: string;
  room_id: string;
  thread_id: string | null;
  sender_kind: GroupSenderKind;
  sender_id: string;
  sender_name: string;
  text: string;
  mentions_json: string;
  files_json: string | null;
  round: number;
  created_at: number;
};

function parseFilesJson(raw: string | null | undefined): FileRef[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    const valid = parsed.filter(
      (item): item is FileRef =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as FileRef).id === "string" &&
        (item as FileRef).id.length > 0 &&
        typeof (item as FileRef).name === "string" &&
        (item as FileRef).name.length > 0 &&
        typeof (item as FileRef).mime === "string",
    );
    return valid.length ? valid : undefined;
  } catch {
    return undefined;
  }
}

const readRoom = (row: RoomRow): NativeGroupRoom => ({
  id: row.id,
  name: row.name,
  description: row.description,
  leadBotId: row.lead_bot_id,
  memberBotIds: JSON.parse(row.member_bot_ids_json) as string[],
  maxRounds: row.max_rounds,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
});
const readMessage = (row: MessageRow): NativeGroupMessage => {
  const files = parseFilesJson(row.files_json);
  return {
    seq: row.seq,
    id: row.id,
    roomId: row.room_id,
    threadId: row.thread_id,
    senderKind: row.sender_kind,
    senderId: row.sender_id,
    senderName: row.sender_name,
    text: row.text,
    mentions: JSON.parse(row.mentions_json) as string[],
    ...(files ? { files } : {}),
    round: row.round,
    createdAt: row.created_at,
  };
};

/** Whether a person may see a bot: everyone sees a shared bot, only its owner a personal one. */
const visibleTo = (bot: Pick<ManagedBotRecord, "shared" | "ownerId">, userId: string) =>
  bot.shared || bot.ownerId === userId;

/** The message that opened a discussion, with what the routine run that posted it was allowed. */
export type GroupOpening = NativeGroupMessage & { mayAct?: boolean };

const RUNNING_KEY = "group_running:";

/** Rooms and their messages, with every membership change checked against the credential policy. */
export class NativeGroupRepository {
  constructor(
    private readonly database: StoreDatabase,
    private readonly bots: GroupBotDirectory,
  ) {}

  private get db() {
    return this.database.db;
  }
  private write<T>(operation: () => T): T {
    return this.db.isTransaction ? operation() : this.database.transaction(operation);
  }

  /** Runs writes that must land together or not at all. */
  atomically<T>(operation: () => T): T {
    return this.write(operation);
  }

  /**
   * The live bot records for a room's members. Refuses one that is gone, archived, unseen by `userId`
   * (the person acting, by default the room's creator) or disallowed.
   */
  memberBots(
    room: Pick<NativeGroupRoom, "createdBy" | "memberBotIds" | "leadBotId">,
    userId: string = room.createdBy,
  ): ManagedBotRecord[] {
    const bots = room.memberBotIds.map((id) => {
      const bot = this.bots.getManagedBot(id);
      if (!bot || bot.archivedAt != null || !visibleTo(bot, userId))
        throw new InvalidInput("Choose assistants that still exist for this group chat.");
      return bot;
    });
    for (const bot of bots)
      assertGroupChatAllowed(
        bot,
        bot.credentialId ? this.bots.getCredential(bot.credentialId) : undefined,
      );
    return bots;
  }

  private validate(room: Omit<NativeGroupRoom, "id" | "createdAt" | "updatedAt" | "archivedAt">) {
    const name = typeof room.name === "string" ? room.name.trim() : "";
    if (!name || name.length > MAX_NAME)
      throw new InvalidInput(`Name the group chat in 1 to ${MAX_NAME} characters.`);
    const description = typeof room.description === "string" ? room.description.trim() : "";
    if (description.length > MAX_DESCRIPTION)
      throw new InvalidInput(`Keep the description under ${MAX_DESCRIPTION} characters.`);
    const members = room.memberBotIds;
    if (
      !Array.isArray(members) ||
      members.length < GROUP_LIMITS.minMembers ||
      members.length > MAX_GROUP_MEMBERS ||
      members.some((id) => typeof id !== "string" || !id || isReservedGroupHandle(id)) ||
      new Set(members).size !== members.length
    )
      throw new InvalidInput(
        `Choose ${GROUP_LIMITS.minMembers} to ${MAX_GROUP_MEMBERS} different assistants for this group chat.`,
      );
    if (!members.includes(room.leadBotId))
      throw new InvalidInput("Choose a lead from this group chat's assistants.");
    if (
      !Number.isInteger(room.maxRounds) ||
      room.maxRounds < 1 ||
      room.maxRounds > MAX_GROUP_ROUNDS
    )
      throw new InvalidInput(`Allow 1 to ${MAX_GROUP_ROUNDS} assistant turns per message.`);
    if (typeof room.createdBy !== "string" || !room.createdBy)
      throw new InvalidInput("Sign in to create a group chat.");
    this.memberBots(room);
    return { ...room, name, description };
  }

  createRoom(input: NativeGroupRoomInput, now = Date.now()): NativeGroupRoom {
    return this.write(() => {
      const room = this.validate({
        name: input.name,
        description: input.description ?? "",
        leadBotId: input.leadBotId,
        memberBotIds: input.memberBotIds,
        maxRounds: input.maxRounds ?? DEFAULT_MAX_ROUNDS,
        createdBy: input.createdBy,
      });
      const id = input.id ?? randomUUID();
      if (this.getRoom(id)) throw new Conflict("A group chat with this ID already exists.");
      this.db
        .prepare(
          `INSERT INTO native_group_rooms(id,name,description,lead_bot_id,member_bot_ids_json,max_rounds,created_by,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          room.name,
          room.description,
          room.leadBotId,
          JSON.stringify(room.memberBotIds),
          room.maxRounds,
          room.createdBy,
          now,
          now,
        );
      return this.getRoom(id)!;
    });
  }

  getRoom(id: string): NativeGroupRoom | undefined {
    const row = this.db.prepare("SELECT * FROM native_group_rooms WHERE id=?").get(id) as
      | RoomRow
      | undefined;
    return row && readRoom(row);
  }

  /** A room that is still open, or NotFound. */
  openRoom(id: string): NativeGroupRoom {
    const room = this.getRoom(id);
    if (!room || room.archivedAt !== undefined)
      throw new NotFound("This group chat is no longer available.");
    return room;
  }

  /** Open rooms, oldest first. Pass a person to list only rooms whose every assistant they can see. */
  listRooms(userId?: string): NativeGroupRoom[] {
    const rooms = (
      this.db
        .prepare(
          "SELECT * FROM native_group_rooms WHERE archived_at IS NULL ORDER BY created_at,rowid",
        )
        .all() as RoomRow[]
    ).map(readRoom);
    return userId === undefined ? rooms : rooms.filter((room) => this.canOpen(room, userId));
  }

  canOpen(room: NativeGroupRoom, userId: string) {
    return room.memberBotIds.every((id) => {
      const bot = this.bots.getManagedBot(id);
      return !!bot && bot.archivedAt == null && visibleTo(bot, userId);
    });
  }

  updateRoom(id: string, patch: NativeGroupRoomPatch, now = Date.now()): NativeGroupRoom {
    return this.write(() => {
      const current = this.openRoom(id);
      const room = this.validate({
        name: patch.name ?? current.name,
        description: patch.description ?? current.description,
        leadBotId: patch.leadBotId ?? current.leadBotId,
        memberBotIds: patch.memberBotIds ?? current.memberBotIds,
        maxRounds: patch.maxRounds ?? current.maxRounds,
        createdBy: current.createdBy,
      });
      this.db
        .prepare(
          `UPDATE native_group_rooms SET name=?,description=?,lead_bot_id=?,member_bot_ids_json=?,max_rounds=?,updated_at=? WHERE id=?`,
        )
        .run(
          room.name,
          room.description,
          room.leadBotId,
          JSON.stringify(room.memberBotIds),
          room.maxRounds,
          now,
          id,
        );
      return this.getRoom(id)!;
    });
  }

  addMember(id: string, botId: string, now = Date.now()) {
    const room = this.openRoom(id);
    if (room.memberBotIds.includes(botId)) return room;
    return this.updateRoom(id, { memberBotIds: [...room.memberBotIds, botId] }, now);
  }

  removeMember(id: string, botId: string, now = Date.now()) {
    const room = this.openRoom(id);
    if (room.leadBotId === botId)
      throw new InvalidInput("Choose another lead before removing this assistant.");
    return this.updateRoom(
      id,
      { memberBotIds: room.memberBotIds.filter((member) => member !== botId) },
      now,
    );
  }

  archiveRoom(id: string, now = Date.now()): boolean {
    return (
      Number(
        this.db
          .prepare(
            "UPDATE native_group_rooms SET archived_at=?,updated_at=? WHERE id=? AND archived_at IS NULL",
          )
          .run(now, now, id).changes,
      ) > 0
    );
  }

  appendMessage(
    input: Omit<NativeGroupMessage, "seq" | "id" | "createdAt"> & { id?: string },
    now = Date.now(),
  ): NativeGroupMessage {
    const filesJson = input.files?.length ? JSON.stringify(input.files) : null;
    const row = this.db
      .prepare(
        `INSERT INTO native_group_messages(id,room_id,thread_id,sender_kind,sender_id,sender_name,text,mentions_json,files_json,round,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
      )
      .get(
        input.id ?? randomUUID(),
        input.roomId,
        input.threadId,
        input.senderKind,
        input.senderId,
        input.senderName,
        input.text,
        JSON.stringify(input.mentions),
        filesJson,
        input.round,
        now,
      ) as MessageRow;
    return readMessage(row);
  }

  getMessage(roomId: string, id: string): NativeGroupMessage | undefined {
    const row = this.db
      .prepare("SELECT * FROM native_group_messages WHERE room_id=? AND id=?")
      .get(roomId, id) as MessageRow | undefined;
    return row && readMessage(row);
  }

  /**
   * A room's messages in order. `threadId` undefined reads everything, null the main timeline, and a message ID
   * that thread with its top-level message first.
   */
  listMessages(
    roomId: string,
    options: { threadId?: string | null; afterSeq?: number; limit?: number } = {},
  ): NativeGroupMessage[] {
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);
    const after = options.afterSeq ?? 0;
    const { threadId } = options;
    const rows =
      threadId === undefined
        ? this.db
            .prepare(
              "SELECT * FROM native_group_messages WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?",
            )
            .all(roomId, after, limit)
        : threadId === null
          ? this.db
              .prepare(
                "SELECT * FROM native_group_messages WHERE room_id=? AND thread_id IS NULL AND seq>? ORDER BY seq LIMIT ?",
              )
              .all(roomId, after, limit)
          : this.db
              .prepare(
                "SELECT * FROM native_group_messages WHERE room_id=? AND (thread_id=? OR id=?) AND seq>? ORDER BY seq LIMIT ?",
              )
              .all(roomId, threadId, threadId, after, limit);
    return (rows as MessageRow[]).map(readMessage);
  }

  /** The newest `limit` messages of one timeline, oldest first: the context a bot's turn reads. */
  recentMessages(roomId: string, threadId: string | null, limit: number): NativeGroupMessage[] {
    const rows =
      threadId === null
        ? this.db
            .prepare(
              "SELECT * FROM native_group_messages WHERE room_id=? AND thread_id IS NULL ORDER BY seq DESC LIMIT ?",
            )
            .all(roomId, limit)
        : this.db
            .prepare(
              "SELECT * FROM native_group_messages WHERE room_id=? AND (thread_id=? OR id=?) ORDER BY seq DESC LIMIT ?",
            )
            .all(roomId, threadId, threadId, limit);
    return (rows as MessageRow[]).map(readMessage).reverse();
  }

  latestSeq(roomId: string): number {
    const row = this.db
      .prepare("SELECT coalesce(max(seq), 0) AS seq FROM native_group_messages WHERE room_id=?")
      .get(roomId) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  getRoomContextExtras(roomId: string): { notes: string; routing: "lead" | "everyone" } {
    const row = this.db
      .prepare("SELECT value FROM metadata WHERE key=?")
      .get(`group_context:${roomId}`) as { value: string } | undefined;
    if (!row) return { notes: "", routing: "lead" };
    try {
      const parsed = JSON.parse(row.value) as { notes?: unknown; routing?: unknown };
      return {
        notes: typeof parsed.notes === "string" ? parsed.notes : "",
        routing: parsed.routing === "everyone" ? "everyone" : "lead",
      };
    } catch {
      return { notes: "", routing: "lead" };
    }
  }

  setRoomContextExtras(roomId: string, extras: { notes: string; routing: "lead" | "everyone" }) {
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(`group_context:${roomId}`, JSON.stringify(extras));
  }

  /** Kept while a discussion runs, so a restart that cuts it off can say so. */
  markDiscussionRunning(roomId: string, threadId: string | null) {
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(`${RUNNING_KEY}${roomId}`, JSON.stringify({ threadId }));
  }

  clearDiscussionRunning(roomId: string) {
    this.db.prepare("DELETE FROM metadata WHERE key=?").run(`${RUNNING_KEY}${roomId}`);
  }

  runningDiscussions(): { roomId: string; threadId: string | null }[] {
    const rows = this.db
      .prepare("SELECT key,value FROM metadata WHERE substr(key,1,?)=?")
      .all(RUNNING_KEY.length, RUNNING_KEY) as { key: string; value: string }[];
    return rows.map(({ key, value }) => ({
      roomId: key.slice(RUNNING_KEY.length),
      threadId: (JSON.parse(value) as { threadId: string | null }).threadId,
    }));
  }

  getRecordedSend(roomId: string, requestId: string): string | undefined {
    const row = this.db
      .prepare("SELECT value FROM metadata WHERE key=?")
      .get(`group_send:${roomId}:${requestId}`) as { value: string } | undefined;
    return row?.value;
  }

  recordSend(roomId: string, requestId: string, messageId: string) {
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(`group_send:${roomId}:${requestId}`, messageId);
  }
}
