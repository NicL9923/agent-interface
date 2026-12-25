import { CHANNEL_TOPIC_MAX } from "../shared/channels.js";
import { InvalidInput } from "../shared/errors.js";
import type { StoreDatabase } from "./store-database.js";

export interface BotChannelRecord {
  botId: string;
  parentBotId: string;
  ownerId: string;
  topic: string;
  createdAt: number;
}

export interface ChannelRequestRecord {
  userId: string;
  requestId: string;
  botId: string;
  parentBotId: string;
  topic: string;
  createdAt: number;
}

type ChannelRow = {
  bot_id: string;
  parent_bot_id: string;
  owner_id: string;
  topic: string;
  created_at: number;
};

type ChannelRequestRow = {
  user_id: string;
  request_id: string;
  bot_id: string;
  parent_bot_id: string;
  topic: string;
  created_at: number;
};

function toChannel(row: ChannelRow): BotChannelRecord {
  return {
    botId: row.bot_id,
    parentBotId: row.parent_bot_id,
    ownerId: row.owner_id,
    topic: row.topic,
    createdAt: row.created_at,
  };
}

function toChannelRequest(row: ChannelRequestRow): ChannelRequestRecord {
  return {
    userId: row.user_id,
    requestId: row.request_id,
    botId: row.bot_id,
    parentBotId: row.parent_bot_id,
    topic: row.topic,
    createdAt: row.created_at,
  };
}

export class ChannelRepository {
  constructor(private readonly database: StoreDatabase) {}
  private get db() {
    return this.database.db;
  }

  getRequest(userId: string, requestId: string): ChannelRequestRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM bot_channel_requests WHERE user_id=? AND request_id=?")
      .get(userId, requestId) as ChannelRequestRow | undefined;
    return row ? toChannelRequest(row) : undefined;
  }

  claimRequest(input: {
    userId: string;
    requestId: string;
    botId: string;
    parentBotId: string;
    topic: string;
    now?: number;
  }): { record: ChannelRequestRecord; claimed: boolean } {
    return this.database.transaction(() => {
      const existing = this.getRequest(input.userId, input.requestId);
      if (existing) return { record: existing, claimed: false };
      this.db
        .prepare(
          "INSERT INTO bot_channel_requests(user_id,request_id,bot_id,parent_bot_id,topic,created_at) VALUES(?,?,?,?,?,?)",
        )
        .run(
          input.userId,
          input.requestId,
          input.botId,
          input.parentBotId,
          input.topic,
          input.now ?? Date.now(),
        );
      return { record: this.getRequest(input.userId, input.requestId)!, claimed: true };
    });
  }

  updateRequestBotId(userId: string, requestId: string, botId: string) {
    this.db
      .prepare("UPDATE bot_channel_requests SET bot_id=? WHERE user_id=? AND request_id=?")
      .run(botId, userId, requestId);
  }

  releaseRequest(userId: string, requestId: string) {
    this.db
      .prepare("DELETE FROM bot_channel_requests WHERE user_id=? AND request_id=?")
      .run(userId, requestId);
  }

  register(input: {
    botId: string;
    parentBotId: string;
    ownerId: string;
    topic: string;
    now?: number;
  }): BotChannelRecord {
    const topic = input.topic.trim();
    if (!topic || topic.length > CHANNEL_TOPIC_MAX)
      throw new InvalidInput(
        `Channel topic must be between 1 and ${CHANNEL_TOPIC_MAX} characters.`,
      );
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO bot_channels(bot_id,parent_bot_id,owner_id,topic,created_at)
         VALUES(?,?,?,?,?)
         ON CONFLICT(bot_id) DO UPDATE SET parent_bot_id=excluded.parent_bot_id,owner_id=excluded.owner_id,topic=excluded.topic`,
      )
      .run(input.botId, input.parentBotId, input.ownerId, topic, now);
    return this.getByBotId(input.botId)!;
  }

  getByBotId(botId: string): BotChannelRecord | undefined {
    const row = this.db.prepare("SELECT * FROM bot_channels WHERE bot_id=?").get(botId) as
      | ChannelRow
      | undefined;
    return row ? toChannel(row) : undefined;
  }

  listForOwner(ownerId: string, parentBotId?: string): BotChannelRecord[] {
    const rows = (
      parentBotId
        ? this.db
            .prepare(
              "SELECT * FROM bot_channels WHERE owner_id=? AND parent_bot_id=? ORDER BY created_at ASC, bot_id ASC",
            )
            .all(ownerId, parentBotId)
        : this.db
            .prepare(
              "SELECT * FROM bot_channels WHERE owner_id=? ORDER BY created_at ASC, bot_id ASC",
            )
            .all(ownerId)
    ) as ChannelRow[];
    return rows.map(toChannel);
  }
}
