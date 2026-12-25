import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fileKeys,
  fileSigner,
  generateFileKey,
  type RegisteredFile,
} from "../src/server/file-signer.js";
import { fileRef, messageIdSchema } from "../src/server/schemas.js";
import { Store } from "../src/server/store.js";
import type { FileRef, Submission } from "../src/shared/types.js";
import { MAX_MIME_LENGTH } from "../src/shared/uploads.js";

const stores: Store[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const open = (path = ":memory:") => {
  const store = new Store(path);
  stores.push(store);
  return store;
};
const registered = (name: string): RegisteredFile => ({
  path: `/workspace/staged/${name}`,
  name,
  mime: "image/png",
  botId: "ranch",
  kind: "upload",
  version: 1,
});
const unknownKeySigner = fileSigner(fileKeys({ id: "gone", secret: "rotated-away-secret" }));
const rotateKey = (store: Store) => {
  const previous = fileSigner(store.files.fileKeys());
  store.db
    .prepare("INSERT INTO metadata(key,value) VALUES(?,?)")
    .run("file_key:newer001", "newer-secret-value-for-testing-key-rotation");
  store.db.prepare("UPDATE metadata SET value=? WHERE key='file_key_current'").run("newer001");
  return {
    older: (name: string): FileRef => previous.signFile(registered(name)),
    files: fileSigner(store.files.fileKeys()),
  };
};
const row = (store: Store, sql: string, ...values: string[]) =>
  (store.db.prepare(sql).get(...values) as { value: string }).value;

describe("the file signing key", () => {
  it("is created once per database and survives reopening", () => {
    const directory = mkdtempSync(join(tmpdir(), "file-key-"));
    directories.push(directory);
    const path = join(directory, "app.sqlite");
    const first = open(path).files.fileKeys().current;
    expect(first.id).toMatch(/^[\w-]+$/);
    expect(first.secret.length).toBeGreaterThanOrEqual(43);
    expect(open(path).files.fileKeys().current).toEqual(first);
    expect(open().files.fileKeys().current.id).not.toBe(first.id);
  });

  it("refuses to sign without its key rather than invent one", () => {
    const store = open();
    store.db.prepare("DELETE FROM metadata WHERE key='file_key_current'").run();
    expect(() => store.files.fileKeys()).toThrow("The file signing key is missing");
  });
});

describe("upgrading stored file identifiers", () => {
  function seeded() {
    const store = open();
    store.accounts.user({ id: "one", email: "one@example.test", name: "One" });
    const { older, files } = rotateKey(store);
    const current = files.signFile(registered("current.png"));
    const stale = unknownKeySigner.signFile(registered("stale.png"));
    store.drafts.saveDraft("one", "ranch", {
      text: "Look",
      attachments: [older("photo.png"), current, stale],
    });
    store.db.prepare("INSERT INTO drafts VALUES(?,?,?)").run("one", "broken", '{"attachments":[');
    store.db.prepare("INSERT INTO notification_events VALUES(?,?,?)").run(
      "event",
      JSON.stringify({
        id: "event",
        botId: "ranch",
        kind: "completed",
        title: "Done",
        occurredAt: "2026-11-14T00:00:00Z",
        files: [older("chart.png")],
      }),
      Date.now(),
    );
    store.presentations.saveAvatar(
      "ranch",
      { mode: "portrait", origin: "uploaded", src: older("portrait.png").url! },
      true,
    );
    store.presentations.saveAvatar(
      "other",
      { mode: "portrait", origin: "uploaded", src: "/api/files/%E0%A4%A" },
      true,
    );
    return { store, files, current, stale };
  }

  it("re-signs identifiers from an earlier key onto the current key", () => {
    const { store, files, current, stale } = seeded();
    expect(store.files.upgradeFileReferences(files)).toEqual({ upgraded: 3, unreadable: 3 });
    const currentOnly = fileSigner(fileKeys(store.files.fileKeys().current));
    const draft = store.drafts.draft("one", "ranch")!;
    expect(draft.attachments.map((file) => file.name)).toEqual([
      "photo.png",
      "current.png",
      "stale.png",
    ]);
    expect(currentOnly.fileValue(draft.attachments[0].id)).toEqual(registered("photo.png"));
    expect(draft.attachments[0].url).toBe(
      `/api/files/${encodeURIComponent(draft.attachments[0].id)}`,
    );
    expect(draft.attachments.slice(1)).toEqual([current, stale]);
    // A draft keeps its revision: devices holding the earlier copy are not told it changed.
    expect(draft.revision).toBe(1);
    const event = JSON.parse(
      row(store, "SELECT value FROM notification_events WHERE id=?", "event"),
    );
    expect(currentOnly.fileValue(event.files[0].id)).toEqual(registered("chart.png"));
    const avatar = store.presentations.presentation("ranch").avatar as { src: string };
    expect(
      currentOnly.fileValue(decodeURIComponent(avatar.src.slice("/api/files/".length))),
    ).toEqual(registered("portrait.png"));
    // What it cannot read stays exactly as it was.
    expect(row(store, "SELECT value FROM drafts WHERE bot_id=?", "broken")).toBe(
      '{"attachments":[',
    );
    expect(store.presentations.presentation("other").avatar).toMatchObject({
      src: "/api/files/%E0%A4%A",
    });
  });

  it("changes nothing on a second start", () => {
    const { store, files } = seeded();
    store.files.upgradeFileReferences(files);
    const snapshot = () =>
      store.db
        .prepare(
          "SELECT value FROM drafts UNION ALL SELECT value FROM notification_events UNION ALL SELECT avatar FROM bot_presentation",
        )
        .all();
    const before = snapshot();
    expect(store.files.upgradeFileReferences(files)).toEqual({ upgraded: 0, unreadable: 3 });
    expect(snapshot()).toEqual(before);
  });

  it("counts a draft entry that is not a file reference and leaves it", () => {
    const store = open();
    store.accounts.user({ id: "one", email: "one@example.test", name: "One" });
    store.db
      .prepare("INSERT INTO drafts VALUES(?,?,?)")
      .run("one", "ranch", JSON.stringify({ text: "", attachments: [null, { name: "no id" }] }));
    expect(store.files.upgradeFileReferences(fileSigner(store.files.fileKeys()))).toEqual({
      upgraded: 0,
      unreadable: 2,
    });
  });

  it("still clears the draft when a device sends the copy it held before the upgrade", () => {
    const store = open();
    store.accounts.user({ id: "one", email: "one@example.test", name: "One" });
    const { older, files } = rotateKey(store);
    const held = { text: "Look", attachments: [older("photo.png")] };
    const { draft } = store.drafts.saveDraft("one", "ranch", held);
    store.files.upgradeFileReferences(files);
    const sent: Submission = {
      requestId: "request",
      botId: "ranch",
      senderId: "one",
      ...held,
      draftBaseRevision: draft.revision,
    };
    store.submissions.intent(sent);
    store.submissions.receipt({ requestId: "request", status: "accepted", messageId: "message" });
    expect(store.drafts.draft("one", "ranch")).toMatchObject({
      text: "",
      attachments: [],
      reason: "sent",
    });
  });

  it.each([
    [
      "names a revision another device has moved past",
      (revision: number) => ({ draftBaseRevision: revision }),
    ],
    ["names no revision", () => ({})],
  ])("clears the draft by content when a device sends its pre-upgrade copy and %s", (_, base) => {
    const store = open();
    store.accounts.user({ id: "one", email: "one@example.test", name: "One" });
    const { older, files } = rotateKey(store);
    const held = { text: "Look", attachments: [older("photo.png")] };
    const { draft } = store.drafts.saveDraft("one", "ranch", held);
    // Another device edits and then restores the same content, so only content equality can clear it.
    store.drafts.saveDraft("one", "ranch", { text: "Look!", attachments: held.attachments });
    store.drafts.saveDraft("one", "ranch", held);
    store.files.upgradeFileReferences(files);
    expect(store.drafts.draft("one", "ranch")!.attachments[0]!.id).not.toBe(
      held.attachments[0]!.id,
    );
    store.submissions.intent({
      requestId: "request",
      botId: "ranch",
      senderId: "one",
      ...held,
      ...base(draft.revision),
    });
    store.submissions.receipt({ requestId: "request", status: "accepted", messageId: "message" });
    expect(store.drafts.draft("one", "ranch")).toMatchObject({
      text: "",
      attachments: [],
      reason: "sent",
    });
  });

  it("treats a device saving its pre-upgrade copy as no change", () => {
    const store = open();
    store.accounts.user({ id: "one", email: "one@example.test", name: "One" });
    const { older, files } = rotateKey(store);
    const held = { text: "Look", attachments: [older("photo.png")] };
    const { draft } = store.drafts.saveDraft("one", "ranch", held);
    store.files.upgradeFileReferences(files);
    const upgraded = store.drafts.draft("one", "ranch")!;
    expect(store.drafts.saveDraft("one", "ranch", held, draft.revision)).toEqual({
      saved: true,
      draft: upgraded,
    });
  });

  it("keeps a draft whose attachment is a different file", () => {
    const store = open();
    store.accounts.user({ id: "one", email: "one@example.test", name: "One" });
    const { older, files } = rotateKey(store);
    store.drafts.saveDraft("one", "ranch", { text: "Look", attachments: [older("other.png")] });
    store.files.upgradeFileReferences(files);
    store.submissions.intent({
      requestId: "request",
      botId: "ranch",
      senderId: "one",
      text: "Look",
      attachments: [older("photo.png")],
    });
    store.submissions.receipt({ requestId: "request", status: "accepted", messageId: "message" });
    expect(store.drafts.draft("one", "ranch")).toMatchObject({ text: "Look" });
  });

  it("leaves submissions as sent, so a device retrying one with its earlier identifiers matches it", () => {
    const store = open();
    store.accounts.user({ id: "one", email: "one@example.test", name: "One" });
    const { older, files } = rotateKey(store);
    const sent: Submission = {
      requestId: "request",
      botId: "ranch",
      senderId: "one",
      text: "Look",
      attachments: [older("photo.png")],
    };
    store.submissions.intent(sent);
    store.files.upgradeFileReferences(files);
    expect(store.submissions.intent(sent)).toMatchObject({ created: false });
  });

  it("re-signs file references stored in transcript_messages.files_json", () => {
    const store = open();
    const { older, files } = rotateKey(store);
    const current = files.signFile(registered("current.png"));
    store.transcripts.appendMessages(
      "ranch",
      [
        {
          id: "m1",
          role: "tool",
          text: "shared",
          files: [older("report.png"), current],
        },
      ],
      "native",
    );
    expect(store.files.upgradeFileReferences(files)).toEqual({ upgraded: 1, unreadable: 0 });
    const currentOnly = fileSigner(fileKeys(store.files.fileKeys().current));
    const saved = store.transcripts.listPage("ranch", { limit: 10 }).messages[0]!;
    expect(saved.files).toHaveLength(2);
    expect(currentOnly.fileValue(saved.files![0]!.id)).toEqual(registered("report.png"));
    expect(saved.files![1]).toEqual(current);
    expect(store.files.upgradeFileReferences(files)).toEqual({ upgraded: 0, unreadable: 0 });
  });

  it("accounts for every FileRef JSON table and re-signs bot_queue.files on key rotation", () => {
    const store = open();
    const tables = (
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    const fileArrayColumns: string[] = [];
    for (const name of tables) {
      const cols = store.db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
      for (const col of cols) {
        if (col.name === "files" || col.name === "files_json") {
          fileArrayColumns.push(`${name}.${col.name}`);
        }
      }
    }
    expect(fileArrayColumns.sort()).toEqual([
      "bot_queue.files",
      "native_group_messages.files_json",
      "transcript_messages.files_json",
    ]);

    const oldKey = generateFileKey();
    const newKey = generateFileKey();
    const oldSigner = fileSigner(fileKeys(oldKey, [oldKey]));
    const rotatedSigner = fileSigner(fileKeys(newKey, [oldKey, newKey]));

    const oldFile = oldSigner.signFile({
      path: "/uploads/photo.png",
      name: "photo.png",
      mime: "image/png",
      botId: "ranch",
      kind: "upload",
      version: 1,
    });
    const currentFile = rotatedSigner.signFile({
      path: "/uploads/already-new.png",
      name: "already-new.png",
      mime: "image/png",
      botId: "ranch",
      kind: "upload",
      version: 1,
    });
    expect(rotatedSigner.isCurrent(oldFile.id)).toBe(false);
    expect(rotatedSigner.isCurrent(currentFile.id)).toBe(true);

    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.queue.enqueue({
      botId: "ranch",
      requestId: randomUUID(),
      senderId: "ada",
      senderName: "Ada",
      text: "Check these",
      files: [
        { id: oldFile.id, name: "photo.png", mime: "image/png", url: oldFile.url },
        { id: currentFile.id, name: "already-new.png", mime: "image/png", url: currentFile.url },
      ],
    });
    store.db
      .prepare(
        `INSERT INTO bot_queue(id,bot_id,request_id,sender_id,sender_name,text,files,position,status,priority,conversation_version,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        randomUUID(),
        "ranch",
        randomUUID(),
        "ada",
        "Ada",
        "corrupt",
        "{not-json",
        99,
        "cancelled",
        0,
        1,
        Date.now(),
        Date.now(),
      );

    const report = store.files.upgradeFileReferences(rotatedSigner);
    expect(report).toEqual({ upgraded: 1, unreadable: 1 });

    const [queued] = store.queue.list("ranch");
    expect(queued.files).toHaveLength(2);
    expect(rotatedSigner.isCurrent(queued.files[0]!.id)).toBe(true);
    expect(queued.files[0]!.url).toBe(`/api/files/${encodeURIComponent(queued.files[0]!.id)}`);
    expect(queued.files[1]!.id).toBe(currentFile.id);
  });

  it("enforces MAX_MIME_LENGTH and messageIdSchema bounds", () => {
    const validId = "abc.def";
    expect(fileRef.safeParse({ id: validId, name: "a.txt", mime: "" }).success).toBe(false);
    expect(
      fileRef.safeParse({ id: validId, name: "a.txt", mime: "a".repeat(MAX_MIME_LENGTH) }).success,
    ).toBe(true);
    expect(
      fileRef.safeParse({ id: validId, name: "a.txt", mime: "a".repeat(MAX_MIME_LENGTH + 1) })
        .success,
    ).toBe(false);

    expect(messageIdSchema.safeParse("").success).toBe(false);
    expect(messageIdSchema.safeParse("m".repeat(512)).success).toBe(true);
    expect(messageIdSchema.safeParse("m".repeat(513)).success).toBe(false);
  });
});
