import { randomUUID } from "node:crypto";
import { InvalidInput } from "../../shared/errors.js";
import type {
  GroupCatalog,
  GroupContext,
  GroupEvent,
  GroupMember,
  GroupMemberActivity,
  GroupPage,
  GroupRequest,
  GroupResponse,
  GroupRoom,
  GroupRouting,
  GroupState,
} from "../../shared/collaboration.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type { FileRef } from "../../shared/types.js";
import {
  GroupCoordinator,
  withRoomNotes,
  type GroupContinuation,
  type GroupTurnInput,
} from "../group-coordinator.js";
import type { GroupOpening, NativeGroupMessage, NativeGroupRoom } from "../store-groups.js";
import type { Store } from "../store.js";
import { roomOrigin } from "../turn-privacy.js";

const LOG_PAGE_LIMIT = 200;

interface StoredRoomExtras {
  notes: string;
  routing: GroupRouting;
}

export type NativeGroupTurnResult = string | { text: string; files?: FileRef[] };

export interface NativeGroupAdapter {
  handle(input: GroupRequest): Promise<GroupResponse>;
  deliverRoutine(
    roomId: string,
    input: {
      messageId?: string;
      routineId: string;
      routineName: string;
      text: string;
      files?: FileRef[];
      failed?: boolean;
      mayAct?: boolean;
    },
  ): GroupEvent;
  watch(roomId: string, listener: () => void): () => void;
  /** Reports discussions a restart cut off. */
  reportInterrupted(): void;
  close(): void;
}

/**
 * Adapts `NativeGroupRepository` + `GroupCoordinator` to the `Runtime.groupRequest` contract used by
 * `/api/groups*`, `GroupWatch`, and the Web & iOS group chat screens.
 */
export function createNativeGroupAdapter({
  store,
  executeTurn,
  now = Date.now,
}: {
  store: Store;
  executeTurn: (
    bot: ManagedBotRecord,
    prompt: string,
    signal: AbortSignal,
    roomId: string,
    mayAct: boolean,
    observe: GroupTurnInput["observe"],
    runId: string,
    continuation: GroupContinuation,
  ) => Promise<NativeGroupTurnResult>;
  now?: () => number;
}): NativeGroupAdapter {
  const repository = store.nativeGroups;
  const activeWork = new Map<string, GroupMemberActivity>();
  const activeRooms = new Set<string>();
  const roomWatchers = new Map<string, Set<() => void>>();

  /**
   * A person's message may act. A routine's post may do only what its run carried: the routine's
   * current setting may have been switched on since.
   */
  function mayAct({ senderKind, mayAct: claimed }: GroupOpening): boolean {
    return senderKind === "human" || claimed === true;
  }

  function notifyRoom(roomId: string) {
    const listeners = roomWatchers.get(roomId);
    if (!listeners?.size) return;
    for (const listener of [...listeners])
      try {
        listener();
      } catch {
        // One broken watcher never stops the others or the room.
      }
  }

  function readExtras(roomId: string): StoredRoomExtras {
    return repository.getRoomContextExtras(roomId);
  }

  function writeExtras(roomId: string, extras: StoredRoomExtras) {
    repository.setRoomContextExtras(roomId, extras);
  }

  function latestSeq(roomId: string): number {
    return repository.latestSeq(roomId);
  }

  function toMember(botId: string): GroupMember {
    const bot = store.managedBots.getManagedBot(botId);
    return {
      member_id: botId,
      profile: botId,
      handle: botId,
      display_name: bot?.name ?? botId,
    };
  }

  function toRoom(room: NativeGroupRoom): GroupRoom {
    return {
      room_id: room.id,
      name: room.name,
      members: room.memberBotIds.map(toMember),
      latest_seq: latestSeq(room.id),
    };
  }

  function toContext(room: NativeGroupRoom): GroupContext {
    const extras = readExtras(room.id);
    return {
      purpose: room.description,
      notes: extras.notes,
      routing: extras.routing,
      lead_member_id: extras.routing === "everyone" ? "" : room.leadBotId,
    };
  }

  function toEvent(message: NativeGroupMessage): GroupEvent {
    const isRoutine =
      message.senderKind === "system" &&
      (message.senderId.startsWith("cron:") || message.senderId.startsWith("cron-notice:"));
    const kind =
      message.senderKind === "human" || isRoutine
        ? "message.user"
        : message.senderKind === "bot"
          ? "message.member"
          : "room.notice";
    const actorKind =
      message.senderKind === "human" || isRoutine
        ? "user"
        : message.senderKind === "bot"
          ? "member"
          : "system";
    return {
      event_id: message.id,
      seq: message.seq,
      kind,
      created_at: Math.floor(message.createdAt / 1000),
      actor: {
        kind: actorKind,
        id: message.senderId,
        display_name: message.senderName,
      },
      payload: {
        text: message.text,
        thread_id: message.threadId ?? message.id,
        ...(message.senderKind === "bot" ? { member_id: message.senderId } : {}),
        ...(message.files?.length ? { files: message.files } : {}),
      },
      ...(message.senderKind === "human" && message.senderId
        ? { sender: { id: message.senderId, name: message.senderName } }
        : {}),
    };
  }

  const coordinator = new GroupCoordinator({
    repository,
    now,
    defaultRecipients: (room) =>
      readExtras(room.id).routing === "everyone" ? [...room.memberBotIds] : [room.leadBotId],
    replyThreadId: (message) => message.threadId ?? message.id,
    executeTurn: async ({ room, bot, prompt, continuation, signal, observe, runId, origin }) => {
      const notes = readExtras(room.id).notes.trim();
      const fullPrompt = notes ? withRoomNotes(prompt, notes) : prompt;
      const handoffOrigin = roomOrigin(room.memberBotIds, (id) =>
        store.presentations.privateOwner(id),
      );
      const result = await executeTurn(
        bot,
        fullPrompt,
        signal,
        room.id,
        mayAct(origin),
        observe,
        runId,
        {
          ...continuation,
          notes,
          ...(origin.senderKind === "human" && origin.senderId
            ? { requester: origin.senderId }
            : {}),
          ...(handoffOrigin !== undefined ? { handoffOrigin } : {}),
        },
      );
      if (typeof result === "string") return { text: result };
      const text = typeof result?.text === "string" ? result.text : "";
      const files = Array.isArray(result?.files) && result.files.length ? result.files : undefined;
      return files ? { text, files } : { text };
    },
  });

  function ensureSubscribed(roomId: string) {
    if (activeRooms.has(roomId)) return;
    activeRooms.add(roomId);
    coordinator.subscribe(roomId, (event) => {
      if (event.type === "turn_started") {
        activeWork.set(roomId, {
          member_id: event.botId,
          status: "running",
          thread_id: event.threadId,
          round_index: event.round - 1,
          started_at: Math.floor(now() / 1000),
        });
      } else if (event.type === "round_finished") {
        activeWork.delete(roomId);
      }
      notifyRoom(roomId);
    });
  }

  function defaultActorId(memberIds: string[]): string {
    const firstUser = store.accounts.users()[0]?.id;
    if (firstUser) return firstUser;
    for (const id of memberIds) {
      const owner = store.managedBots.getManagedBot(id)?.ownerId;
      if (owner) return owner;
    }
    return "household";
  }

  async function handle(input: GroupRequest): Promise<GroupResponse> {
    switch (input.operation) {
      case "list": {
        const rooms = repository.listRooms().map(toRoom);
        return {
          supported: true,
          canSend: true,
          settings: true,
          routineDelivery: true,
          rooms,
        } satisfies GroupCatalog;
      }
      case "create": {
        const existing = repository.getRoom(input.roomId);
        if (existing && existing.archivedAt === undefined) return { room: toRoom(existing) };
        const memberIds = input.members.map((member) => member.profile);
        const leadBotId = memberIds[0];
        if (!leadBotId || memberIds.length < 2)
          throw new InvalidInput("Choose at least 2 assistants for a group chat.");
        const created = repository.createRoom(
          {
            id: input.roomId,
            name: input.name,
            leadBotId,
            memberBotIds: memberIds,
            createdBy: input.actorId?.trim() || defaultActorId(memberIds),
          },
          now(),
        );
        return { room: toRoom(created) };
      }
      case "state": {
        const room = repository.openRoom(input.roomId);
        const running = coordinator.isRunning(room.id);
        const activity = activeWork.get(room.id);
        return {
          room: toRoom(room),
          driver_status: {
            running,
            working: running,
            blocked: false,
            pending_actions: [],
            member_activity: activity ? [activity] : [],
            max_rounds: room.maxRounds,
          },
          context: toContext(room),
        } satisfies GroupState;
      }
      case "log": {
        const room = repository.openRoom(input.roomId);
        const messages = repository.listMessages(room.id, {
          afterSeq: input.since,
          limit: LOG_PAGE_LIMIT,
        });
        const events = messages.map(toEvent);
        const latest = latestSeq(room.id);
        const cursor = events.at(-1)?.seq ?? input.since;
        return {
          events,
          cursor,
          latest_seq: latest,
          has_more: messages.length === LOG_PAGE_LIMIT && cursor < latest,
        } satisfies GroupPage;
      }
      case "send": {
        const room = repository.openRoom(input.roomId);
        const recorded = repository.getRecordedSend(room.id, input.requestId);
        if (recorded) {
          const previous = repository.getMessage(room.id, recorded);
          if (previous) return { accepted: true, event: toEvent(previous) };
        }
        const actorId = input.actorId?.trim() || room.createdBy;
        const actorName =
          input.actorName?.trim() || store.accounts.getUser(actorId)?.name || "Household member";
        // Clients generate a fresh threadId for new topics and reuse an existing root event_id for thread replies.
        const root = input.threadId ? repository.getMessage(room.id, input.threadId) : undefined;
        const resolvedThreadId = root && root.threadId === null ? root.id : null;
        ensureSubscribed(room.id);
        const { message } = coordinator.sendHumanMessage(room.id, {
          userId: actorId,
          userName: actorName,
          text: input.text,
          threadId: resolvedThreadId,
        });
        repository.recordSend(room.id, input.requestId, message.id);
        return { accepted: true, event: toEvent(message) };
      }
      case "stop": {
        repository.openRoom(input.roomId);
        const stopped = coordinator.stopRoom(input.roomId);
        if (stopped) notifyRoom(input.roomId);
        return { cancelled: stopped ? 1 : 0 };
      }
      case "context": {
        const current = repository.openRoom(input.roomId);
        const leadBotId =
          input.routing === "lead" && input.leadMemberId ? input.leadMemberId : current.leadBotId;
        if (!current.memberBotIds.includes(leadBotId))
          throw new InvalidInput("Choose a lead from this group's assistants.");
        const updated = repository.updateRoom(
          current.id,
          { description: input.purpose, leadBotId },
          now(),
        );
        writeExtras(current.id, { notes: input.notes, routing: input.routing });
        const notice = repository.appendMessage(
          {
            id: randomUUID(),
            roomId: current.id,
            threadId: null,
            senderKind: "system",
            senderId: current.id,
            senderName: updated.name,
            text: "Updated group settings.",
            mentions: [],
            round: 0,
          },
          now(),
        );
        notifyRoom(current.id);
        return { context: toContext(updated), event: toEvent(notice) };
      }
      case "update": {
        const current = repository.openRoom(input.roomId);
        const memberBotIds = input.members
          ? input.members.map((member) => member.profile)
          : undefined;
        if (memberBotIds && memberBotIds.length < 2)
          throw new InvalidInput("Choose at least 2 assistants for a group chat.");
        const nextMembers = memberBotIds ?? current.memberBotIds;
        const leadBotId = nextMembers.includes(current.leadBotId)
          ? current.leadBotId
          : (nextMembers[0] ?? current.leadBotId);
        const updated = repository.updateRoom(
          current.id,
          {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(memberBotIds !== undefined ? { memberBotIds, leadBotId } : {}),
            ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
          },
          now(),
        );
        const changes: string[] = [];
        if (input.name !== undefined && input.name !== current.name)
          changes.push(`renamed to "${updated.name}"`);
        if (memberBotIds !== undefined) changes.push("updated members");
        if (input.maxRounds !== undefined && input.maxRounds !== current.maxRounds)
          changes.push(`max turns set to ${updated.maxRounds}`);
        if (changes.length) {
          repository.appendMessage(
            {
              id: randomUUID(),
              roomId: current.id,
              threadId: null,
              senderKind: "system",
              senderId: current.id,
              senderName: updated.name,
              text: `Group ${changes.join(", ")}.`,
              mentions: [],
              round: 0,
            },
            now(),
          );
        }
        notifyRoom(current.id);
        return { room: toRoom(updated) };
      }
      case "archive": {
        repository.openRoom(input.roomId);
        coordinator.stopRoom(input.roomId);
        repository.archiveRoom(input.roomId, now());
        notifyRoom(input.roomId);
        return { archived: true as const };
      }
    }
  }

  function deliverRoutine(
    roomId: string,
    input: {
      messageId?: string;
      routineId: string;
      routineName: string;
      text: string;
      files?: FileRef[];
      failed?: boolean;
      mayAct?: boolean;
    },
  ): GroupEvent {
    ensureSubscribed(roomId);
    const { message } = coordinator.deliverRoutineMessage(roomId, input);
    return toEvent(message);
  }

  function watch(roomId: string, listener: () => void): () => void {
    ensureSubscribed(roomId);
    let set = roomWatchers.get(roomId);
    if (!set) roomWatchers.set(roomId, (set = new Set()));
    const entry = () => listener();
    set.add(entry);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      set.delete(entry);
      if (!set.size && roomWatchers.get(roomId) === set) roomWatchers.delete(roomId);
    };
  }

  function close() {
    coordinator.shutdown();
    activeWork.clear();
    roomWatchers.clear();
  }

  return {
    handle,
    deliverRoutine,
    watch,
    reportInterrupted: () => coordinator.reportInterrupted(),
    close,
  };
}
