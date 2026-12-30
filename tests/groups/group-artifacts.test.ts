import { quietLog } from "../../src/server/logging.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InvalidInput } from "../../src/shared/errors.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";
import type { GroupMember, GroupPage } from "../../src/shared/collaboration.js";
import type { FileRef } from "../../src/shared/types.js";
import { fileKeys, fileSigner, type RegisteredFile } from "../../src/server/file-signer.js";
import { formatGroupPrompt, GroupCoordinator } from "../../src/server/group-coordinator.js";
import {
  createNativeGroupAdapter,
  type NativeGroupTurnResult,
} from "../../src/server/harness/native-groups.js";
import { createNativeRoutinesService } from "../../src/server/harness/native-routines.js";
import { Store } from "../../src/server/store.js";
import { groupEventFiles } from "../../src/components/GroupChats.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MEMBERS: GroupMember[] = [
  { member_id: "alpha", profile: "alpha", handle: "alpha", display_name: "Alpha" },
  { member_id: "beta", profile: "beta", handle: "beta", display_name: "Beta" },
];

const sampleFile = (id: string, name: string, mime = "image/png"): FileRef => ({
  id,
  name,
  mime,
  size: 1024,
  url: `/api/files/${encodeURIComponent(id)}`,
});

function createSeededStore() {
  const clock = 1_790_000_000_000;
  const store = new Store(":memory:");
  store.accounts.user({ id: "one", email: "one@example.test", name: "Alice" });
  store.accounts.user({ id: "two", email: "two@example.test", name: "Bob" });
  store.managedBots.upsertCredential({
    id: "cred-1",
    label: "Test key",
    kind: "api_key",
    vendor: "openai",
    envVar: "TEST_API_KEY",
    allowedHarnesses: ["codex"],
  });
  const mkBot = (
    id: string,
    name: string,
    overrides: Partial<ManagedBotRecord> = {},
  ): ManagedBotRecord => ({
    id,
    name,
    description: "",
    instructions: "",
    harness: "codex",
    model: "model-1",
    provider: "openai",
    reasoning: "",
    speed: "",
    ownerId: "one",
    ownerOsUser: "alice",
    shared: true,
    credentialId: "cred-1",
    enabledTools: [],
    enabledSkills: [],
    enabledMcpServers: [],
    createdAt: clock,
    updatedAt: clock,
    ...overrides,
  });
  store.managedBots.upsertManagedBot(mkBot("alpha", "Alpha"));
  store.managedBots.upsertManagedBot(mkBot("beta", "Beta"));
  store.managedBots.upsertManagedBot(
    mkBot("private-bot", "Private Bot", { shared: false, ownerId: "one" }),
  );
  cleanups.push(() => store.close());
  return { store, clock };
}

async function waitUntil(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

describe("group-coordinator files_json persistence and reading", () => {
  it("persists files on appendMessage and reads them via getMessage, listMessages, and recentMessages", () => {
    const { store, clock } = createSeededStore();
    const room = store.nativeGroups.createRoom(
      {
        id: "room-files",
        name: "Files Room",
        leadBotId: "alpha",
        memberBotIds: ["alpha", "beta"],
        createdBy: "one",
      },
      clock,
    );
    const chart = sampleFile("sig-chart", "chart.png", "image/png");
    const report = sampleFile("sig-report", "summary.pdf", "application/pdf");

    const saved = store.nativeGroups.appendMessage(
      {
        roomId: room.id,
        threadId: null,
        senderKind: "bot",
        senderId: "alpha",
        senderName: "Alpha",
        text: "Attached two files.",
        mentions: [],
        files: [chart, report],
        round: 1,
      },
      clock,
    );
    expect(saved.files).toEqual([chart, report]);
    expect(store.nativeGroups.getMessage(room.id, saved.id)?.files).toEqual([chart, report]);
    expect(store.nativeGroups.listMessages(room.id)[0]?.files).toEqual([chart, report]);
    expect(store.nativeGroups.recentMessages(room.id, null, 10)[0]?.files).toEqual([chart, report]);

    // Empty files array stores NULL and omits files on read.
    const emptyFiles = store.nativeGroups.appendMessage(
      {
        roomId: room.id,
        threadId: null,
        senderKind: "bot",
        senderId: "beta",
        senderName: "Beta",
        text: "No attachments here.",
        mentions: [],
        files: [],
        round: 1,
      },
      clock + 1,
    );
    expect(emptyFiles.files).toBeUndefined();
    const rawRow = store.db
      .prepare("SELECT files_json FROM native_group_messages WHERE id=?")
      .get(emptyFiles.id) as { files_json: string | null };
    expect(rawRow.files_json).toBeNull();
  });

  it.each([
    ["invalid JSON", "{not valid json"],
    ["non-array JSON object", '{"id":"x","name":"a.txt","mime":"text/plain"}'],
    ["JSON primitive", "42"],
    ["empty JSON array", "[]"],
    ["array of malformed items", '[null, {"id": 123}, {"name":"missing-id","mime":"text/plain"}]'],
  ])("handles %s in files_json without throwing and returns undefined", (_label, rawFilesJson) => {
    const { store, clock } = createSeededStore();
    const room = store.nativeGroups.createRoom(
      {
        id: "room-malformed",
        name: "Malformed",
        leadBotId: "alpha",
        memberBotIds: ["alpha", "beta"],
        createdBy: "one",
      },
      clock,
    );
    store.db
      .prepare(
        `INSERT INTO native_group_messages(id,room_id,thread_id,sender_kind,sender_id,sender_name,text,mentions_json,files_json,round,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        "m-bad",
        room.id,
        null,
        "bot",
        "alpha",
        "Alpha",
        "Message survives",
        "[]",
        rawFilesJson,
        1,
        clock,
      );

    const read = store.nativeGroups.getMessage(room.id, "m-bad");
    expect(read).toBeDefined();
    expect(read?.text).toBe("Message survives");
    expect(read?.files).toBeUndefined();
  });

  it("includes attached file names in formatGroupPrompt and supports files-only routine delivery", () => {
    const { store, clock } = createSeededStore();
    const room = store.nativeGroups.createRoom(
      {
        id: "room-coord",
        name: "Coord",
        leadBotId: "alpha",
        memberBotIds: ["alpha", "beta"],
        createdBy: "one",
      },
      clock,
    );
    const coordinator = new GroupCoordinator({
      repository: store.nativeGroups,
      executeTurn: async () => ({ text: "" }),
      now: () => clock,
    });
    const file = sampleFile("sig-1", "daily\nreport.pdf", "application/pdf");

    const { message } = coordinator.deliverRoutineMessage(room.id, {
      routineId: "rt-files-only",
      routineName: "Daily Report",
      text: "",
      files: [file],
    });
    expect(message.text).toBe("");
    expect(message.files).toEqual([file]);

    const prompt = formatGroupPrompt(room, { name: "Alpha" }, [message]);
    expect(prompt).toContain("[room]: [Attached files: daily report.pdf]");

    expect(() =>
      coordinator.deliverRoutineMessage(room.id, {
        routineId: "rt-empty",
        routineName: "Empty",
        text: "   ",
        files: [],
      }),
    ).toThrow(InvalidInput);
  });
});

describe("native-groups adapter file artifacts", () => {
  it("accepts { text, files } (with text and files-only) and plain string from executeTurn, and emits payload.files", async () => {
    const { store, clock } = createSeededStore();
    const chart = sampleFile("sig-chart", "chart.png", "image/png");
    const csv = sampleFile("sig-csv", "data.csv", "text/csv");

    let call = 0;
    const replies: NativeGroupTurnResult[] = [
      { text: "See the chart below.", files: [chart] },
      { text: "   ", files: [csv] },
      "Plain string reply",
      { text: "   ", files: [] },
    ];
    const adapter = createNativeGroupAdapter({
      store,
      now: () => clock,
      executeTurn: async () => replies[call++] ?? "",
    });
    cleanups.push(() => adapter.close());

    await adapter.handle({
      operation: "create",
      roomId: "r-art",
      name: "Artifacts",
      members: MEMBERS,
      actorId: "one",
    });

    // 1. Bot reply with text + files
    await adapter.handle({
      operation: "send",
      roomId: "r-art",
      requestId: randomUUID(),
      threadId: randomUUID(),
      text: "Generate a chart",
      actorId: "one",
      actorName: "Alice",
    });
    await waitUntil(async () => {
      const page = (await adapter.handle({
        operation: "log",
        roomId: "r-art",
        since: 0,
      })) as GroupPage;
      return page.events.length >= 2;
    }, "text+files reply");

    // 2. Bot reply with files only (whitespace text)
    await adapter.handle({
      operation: "send",
      roomId: "r-art",
      requestId: randomUUID(),
      threadId: randomUUID(),
      text: "Export CSV only",
      actorId: "one",
      actorName: "Alice",
    });
    await waitUntil(async () => {
      const page = (await adapter.handle({
        operation: "log",
        roomId: "r-art",
        since: 0,
      })) as GroupPage;
      return page.events.length >= 4;
    }, "files-only reply");

    // 3. Plain string reply (backward compat, no files key on payload)
    await adapter.handle({
      operation: "send",
      roomId: "r-art",
      requestId: randomUUID(),
      threadId: randomUUID(),
      text: "Plain reply",
      actorId: "one",
      actorName: "Alice",
    });
    await waitUntil(async () => {
      const page = (await adapter.handle({
        operation: "log",
        roomId: "r-art",
        since: 0,
      })) as GroupPage;
      return page.events.length >= 6;
    }, "plain string reply");

    // 4. Empty text + empty files produces no bot message
    await adapter.handle({
      operation: "send",
      roomId: "r-art",
      requestId: randomUUID(),
      threadId: randomUUID(),
      text: "Silent turn",
      actorId: "one",
      actorName: "Alice",
    });
    await waitUntil(async () => {
      const state = await adapter.handle({ operation: "state", roomId: "r-art" });
      return !("driver_status" in state && state.driver_status?.running);
    }, "empty turn settles");

    const log = (await adapter.handle({
      operation: "log",
      roomId: "r-art",
      since: 0,
    })) as GroupPage;
    expect(log.events).toHaveLength(7);

    const textAndFilesEvent = log.events[1]!;
    expect(textAndFilesEvent.kind).toBe("message.member");
    expect(textAndFilesEvent.payload.text).toBe("See the chart below.");
    expect(textAndFilesEvent.payload.files).toEqual([chart]);

    const filesOnlyEvent = log.events[3]!;
    expect(filesOnlyEvent.kind).toBe("message.member");
    expect(filesOnlyEvent.payload.text).toBe("");
    expect(filesOnlyEvent.payload.files).toEqual([csv]);

    const plainEvent = log.events[5]!;
    expect(plainEvent.kind).toBe("message.member");
    expect(plainEvent.payload.text).toBe("Plain string reply");
    expect("files" in plainEvent.payload).toBe(false);
  });

  it("delivers routine posts with files (both with text and files-only) and omits files when absent", async () => {
    const { store, clock } = createSeededStore();
    const adapter = createNativeGroupAdapter({
      store,
      now: () => clock,
      executeTurn: async () => "ok",
    });
    cleanups.push(() => adapter.close());

    await adapter.handle({
      operation: "create",
      roomId: "r-routine",
      name: "Routine Room",
      members: MEMBERS,
      actorId: "one",
    });

    const digest = sampleFile("sig-digest", "digest.md", "text/markdown");
    const withText = adapter.deliverRoutine("r-routine", {
      routineId: "rt-1",
      routineName: "Morning Digest",
      text: "Fresh summary ready.",
      files: [digest],
    });
    expect(withText.kind).toBe("message.user");
    expect(withText.payload.text).toBe("Fresh summary ready.");
    expect(withText.payload.files).toEqual([digest]);

    const chart = sampleFile("sig-only", "metrics.png", "image/png");
    const filesOnly = adapter.deliverRoutine("r-routine", {
      routineId: "rt-2",
      routineName: "Metrics Snapshot",
      text: "",
      files: [chart],
    });
    expect(filesOnly.payload.text).toBe("");
    expect(filesOnly.payload.files).toEqual([chart]);

    const textOnly = adapter.deliverRoutine("r-routine", {
      routineId: "rt-3",
      routineName: "Plain Notice",
      text: "All clear.",
    });
    expect("files" in textOnly.payload).toBe(false);

    const log = (await adapter.handle({
      operation: "log",
      roomId: "r-routine",
      since: 0,
    })) as GroupPage;
    expect(log.events.map((e) => e.payload.files)).toEqual([[digest], [chart], undefined]);
  });
});

describe("store-files upgradeFileReferences for native_group_messages", () => {
  const registered = (name: string): RegisteredFile => ({
    path: `/workspace/staged/${name}`,
    name,
    mime: "image/png",
    botId: "alpha",
    kind: "upload",
    version: 1,
  });

  it("re-signs old-key file references in native_group_messages and leaves unreadable rows intact", () => {
    const { store, clock } = createSeededStore();
    const previous = fileSigner(store.files.fileKeys());
    store.db
      .prepare("INSERT INTO metadata(key,value) VALUES(?,?)")
      .run("file_key:newer001", "newer-secret-value-for-testing-group-key-rotation");
    store.db.prepare("UPDATE metadata SET value=? WHERE key='file_key_current'").run("newer001");
    const files = fileSigner(store.files.fileKeys());
    const unknownKeySigner = fileSigner(fileKeys({ id: "gone", secret: "unknown-secret-value" }));

    const oldFile = previous.signFile(registered("group-old.png"));
    const currentFile = files.signFile(registered("group-current.png"));
    const staleFile = unknownKeySigner.signFile(registered("group-stale.png"));

    const room = store.nativeGroups.createRoom(
      {
        id: "r-upgrade",
        name: "Upgrade Room",
        leadBotId: "alpha",
        memberBotIds: ["alpha", "beta"],
        createdBy: "one",
      },
      clock,
    );
    const saved = store.nativeGroups.appendMessage(
      {
        roomId: room.id,
        threadId: null,
        senderKind: "bot",
        senderId: "alpha",
        senderName: "Alpha",
        text: "Mixed files",
        mentions: [],
        files: [oldFile, currentFile, staleFile],
        round: 1,
      },
      clock,
    );
    // Insert a malformed files_json row and a non-array JSON row to ensure pass resilience.
    store.db
      .prepare(
        `INSERT INTO native_group_messages(id,room_id,thread_id,sender_kind,sender_id,sender_name,text,mentions_json,files_json,round,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run("m-corrupt", room.id, null, "bot", "alpha", "Alpha", "bad", "[]", "[broken", 1, clock);
    store.db
      .prepare(
        `INSERT INTO native_group_messages(id,room_id,thread_id,sender_kind,sender_id,sender_name,text,mentions_json,files_json,round,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run("m-obj", room.id, null, "bot", "alpha", "Alpha", "obj", "[]", '{"a":1}', 1, clock);

    expect(store.files.upgradeFileReferences(files)).toEqual({ upgraded: 1, unreadable: 3 });

    const currentOnly = fileSigner(fileKeys(store.files.fileKeys().current));
    const reloaded = store.nativeGroups.getMessage(room.id, saved.id)!;
    expect(reloaded.files).toHaveLength(3);
    expect(currentOnly.fileValue(reloaded.files![0]!.id)).toEqual(registered("group-old.png"));
    expect(reloaded.files![0]!.url).toBe(
      `/api/files/${encodeURIComponent(reloaded.files![0]!.id)}`,
    );
    expect(reloaded.files![1]).toEqual(currentFile);
    expect(reloaded.files![2]).toEqual(staleFile);

    // Malformed rows stay byte-for-byte untouched.
    const corruptRaw = store.db
      .prepare("SELECT files_json FROM native_group_messages WHERE id=?")
      .get("m-corrupt") as { files_json: string };
    expect(corruptRaw.files_json).toBe("[broken");

    // Second pass is a no-op for upgraded entries.
    expect(store.files.upgradeFileReferences(files)).toEqual({ upgraded: 0, unreadable: 3 });
  });
});

describe("native-routines group artifact delivery", () => {
  it("passes routine files through to deliverToGroup for text+files and files-only outputs, while respecting roomLeaks", async () => {
    const { store, clock } = createSeededStore();
    const sharedRoom = store.nativeGroups.createRoom(
      {
        id: "shared-room",
        name: "Shared",
        leadBotId: "alpha",
        memberBotIds: ["alpha", "beta"],
        createdBy: "one",
      },
      clock,
    );
    const deliveries: {
      roomId: string;
      input: { routineId: string; routineName: string; text: string; files?: FileRef[] };
    }[] = [];

    let nextOutput = "";
    let nextFiles: FileRef[] = [];
    const service = createNativeRoutinesService({
      log: quietLog,
      store,
      runtimeId: "native",
      assertOpen: () => {},
      getBot: (id) => store.managedBots.getManagedBot(id),
      requireBot: (id) => {
        const bot = store.managedBots.getManagedBot(id);
        if (!bot) throw new Error(`Missing bot ${id}`);
        return bot;
      },
      cwdFor: async () => "/tmp",
      effectiveOsUserFor: () => undefined,
      mergedEnvFor: (_bot, env) => env,
      redactText: (_botId, text) => text,
      runOneShotPrompt: async (
        _bot,
        _source,
        _prefix,
        _prompt,
        _signal,
        _model,
        _provider,
        onArtifacts,
      ) => {
        if (nextFiles.length) onArtifacts?.(nextFiles);
        return nextOutput;
      },
      deliverToGroup: (roomId, input) => {
        deliveries.push({ roomId, input });
      },
      onDelivered: vi.fn(),
    });
    cleanups.push(() => service.stop());

    const routine = await service.saveRoutine({
      botId: "alpha",
      name: "Weekly Chart",
      prompt: "Create weekly chart",
      schedule: "every 1h",
      enabled: true,
      roomIds: [sharedRoom.id],
    });

    // 1. Text + files
    const chart = sampleFile("sig-weekly", "weekly.png", "image/png");
    nextOutput = "Weekly numbers attached.";
    nextFiles = [chart];
    await service.runNow(routine.id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toEqual({
      roomId: sharedRoom.id,
      input: {
        messageId: expect.any(String),
        routineId: routine.id,
        routineName: "Weekly Chart",
        mayAct: false,
        text: "Weekly numbers attached.",
        files: [chart],
      },
    });

    // 2. Files-only (empty output text) still delivers to group room
    const csv = sampleFile("sig-csv", "weekly.csv", "text/csv");
    nextOutput = "   ";
    nextFiles = [csv];
    await service.runNow(routine.id);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toEqual({
      roomId: sharedRoom.id,
      input: {
        messageId: expect.any(String),
        routineId: routine.id,
        routineName: "Weekly Chart",
        mayAct: false,
        text: "",
        files: [csv],
      },
    });

    // 3. Text-only omits files property
    nextOutput = "Nothing to attach.";
    nextFiles = [];
    await service.runNow(routine.id);
    expect(deliveries).toHaveLength(3);
    expect(deliveries[2]).toEqual({
      roomId: sharedRoom.id,
      input: {
        messageId: expect.any(String),
        routineId: routine.id,
        routineName: "Weekly Chart",
        mayAct: false,
        text: "Nothing to attach.",
      },
    });
    expect("files" in deliveries[2]!.input).toBe(false);

    // 4. Silent answer with no files is suppressed
    nextOutput = "[SILENT]";
    nextFiles = [];
    await service.runNow(routine.id);
    expect(deliveries).toHaveLength(3);

    // 4b. Silent answer with files still delivers files-only (empty text)
    const silentPdf = sampleFile("sig-silent-pdf", "snapshot.pdf", "application/pdf");
    nextOutput = "NO_REPLY";
    nextFiles = [silentPdf];
    await service.runNow(routine.id);
    expect(deliveries).toHaveLength(4);
    expect(deliveries[3]).toEqual({
      roomId: sharedRoom.id,
      input: {
        messageId: expect.any(String),
        routineId: routine.id,
        routineName: "Weekly Chart",
        mayAct: false,
        text: "",
        files: [silentPdf],
      },
    });

    // 5. Personal bot routine with files does not leak into a shared room
    const privateRoutine = await service.saveRoutine({
      botId: "private-bot",
      name: "Private Report",
      prompt: "Personal notes",
      schedule: "every 1h",
      enabled: true,
      roomIds: [],
    });
    // Force a shared room ID into routine rooms metadata to verify runtime leak guard.
    store.nativeRoutines.setRooms(privateRoutine.id, [sharedRoom.id]);
    nextOutput = "";
    nextFiles = [sampleFile("sig-secret", "secret.pdf", "application/pdf")];
    await service.runNow(privateRoutine.id);
    expect(deliveries).toHaveLength(4);
  });
});

describe("groupEventFiles web payload parser", () => {
  it("extracts valid FileRef items and ignores malformed payloads", () => {
    expect(
      groupEventFiles({
        files: [
          {
            id: "f1",
            name: "photo.png",
            mime: "image/png",
            size: 2048,
            url: "/api/files/f1",
          },
          { id: "f2", name: "notes.txt", mime: "text/plain", size: Number.NaN },
          null,
          { id: "", name: "empty-id.txt", mime: "text/plain" },
          { id: "f3", name: "", mime: "text/plain" },
          { id: "f4", name: "missing-mime.txt" },
        ],
      }),
    ).toEqual([
      { id: "f1", name: "photo.png", mime: "image/png", size: 2048, url: "/api/files/f1" },
      { id: "f2", name: "notes.txt", mime: "text/plain" },
    ]);
    expect(groupEventFiles({})).toEqual([]);
    expect(groupEventFiles({ files: "invalid" })).toEqual([]);
  });
});
