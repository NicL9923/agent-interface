import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import {
  fileKeys,
  fileSigner,
  generateFileKey,
  type RegisteredFile,
} from "../src/server/file-signer.js";
import { createWorkspaceFileStore } from "../src/server/harness/workspace-files.js";
import { createArtifactMcpTools, inferArtifactMime } from "../src/server/mcp/artifact-tools.js";
import { fileRef, messageIdSchema } from "../src/server/schemas.js";
import { Store } from "../src/server/store.js";
import { ARTIFACT_MIME_BY_EXTENSION } from "../src/shared/artifacts.js";
import { InvalidInput, NotFound } from "../src/shared/errors.js";
import type { ManagedBotRecord } from "../src/shared/harness.js";
import type { FileRef, Submission } from "../src/shared/types.js";
import {
  MAX_MIME_LENGTH,
  MAX_UPLOAD_BYTES,
  normalizeMime,
  validateDisplayFilename,
} from "../src/shared/uploads.js";
import { botFixture, capabilitiesFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const stores: Store[] = [];
const directories: string[] = [];
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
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

describe("uploads, display filenames, and workspace file limits", () => {
  const uploadOrigin = "https://household.example.test";
  function makeUploadConfig() {
    return loadConfig({
      NODE_ENV: "production",
      APP_ORIGIN: uploadOrigin,
      APP_DATABASE: ":memory:",
      GOOGLE_CLIENT_ID: "fixture-client",
      HOUSEHOLD_EMAILS: "ada@example.invalid,sam@example.invalid",
    });
  }
  function multipartPayload(filename: string, contentType: string, content: string) {
    const boundary = "----WildBotsUploadBoundary";
    const body = [
      `--${boundary}`,
      `Content-Disposition: form-data; name="file"; filename="${filename}"`,
      `Content-Type: ${contentType}`,
      "",
      content,
      `--${boundary}--`,
      "",
    ].join("\r\n");
    return {
      contentType: `multipart/form-data; boundary=${boundary}`,
      payload: Buffer.from(body, "utf8"),
    };
  }

  it("normalizes MIME strings and enforces display filename safety guards", () => {
    expect(normalizeMime(" TEXT/PLAIN ; charset=utf-8 ")).toBe("text/plain");
    expect(normalizeMime("Image/PNG")).toBe("image/png");
    expect(normalizeMime("")).toBe("");

    expect(validateDisplayFilename("  report-2026.pdf  ")).toEqual({
      ok: true,
      name: "report-2026.pdf",
    });

    for (const bad of [
      "",
      "   ",
      ".",
      "..",
      "dir/file.txt",
      "dir\\file.txt",
      "a".repeat(256),
      "bad\x00name.txt",
      "bad\x1fname.txt",
      "bad\x7fname.txt",
      "spoof\u202Egpj.exe",
      "bidi\u2066name.txt",
      "ltr\u200Ename.txt",
      "alm\u061Cname.txt",
    ]) {
      const checked = validateDisplayFilename(bad);
      expect(checked.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("normalizes upload MIME and rejects empty read-position messageId in conversation routes", async () => {
    const uploaded: { name: string; mime: string; size: number }[] = [];
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => [botFixture({ id: "scout", name: "Scout" })],
      capabilities: async () =>
        capabilitiesFixture({
          uploads: { supported: true },
          generatedFiles: { supported: true },
        }),
      upload: async (_botId, file) => {
        uploaded.push({ name: file.name, mime: file.mime, size: file.data.length });
        return {
          id: "file-1",
          name: file.name,
          mime: file.mime,
          size: file.data.length,
          url: "/api/files/file-1",
        };
      },
      download: async (id) => {
        const mime =
          id === "mov-1" ? "video/quicktime" : id === "m4a-1" ? "audio/m4a" : "text/html";
        const name = id === "mov-1" ? "clip.mov" : id === "m4a-1" ? "memo.m4a" : "page.html";
        return {
          name,
          mime,
          size: 4,
          body: new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1, 2, 3, 4]));
              c.close();
            },
          }),
        };
      },
    });
    const built = await createApp(makeUploadConfig(), runtime);
    cleanups.push(() => built.app.close());
    const headers = signIn(built.store, uploadOrigin, "ada");

    // Parameterized text/plain MIME is normalized before validation and runtime.upload.
    const form = multipartPayload("notes.txt", "TEXT/PLAIN; charset=utf-8", "hello");
    const okUpload = await built.app.inject({
      method: "POST",
      url: "/api/bots/scout/uploads",
      headers: { ...headers, "content-type": form.contentType },
      payload: form.payload,
    });
    expect(okUpload.statusCode).toBe(200);
    expect(uploaded).toEqual([{ name: "notes.txt", mime: "text/plain", size: 5 }]);

    // Unsupported MIME still fails with 415.
    const badForm = multipartPayload("page.html", "text/html; charset=utf-8", "<b>hi</b>");
    const badUpload = await built.app.inject({
      method: "POST",
      url: "/api/bots/scout/uploads",
      headers: { ...headers, "content-type": badForm.contentType },
      payload: badForm.payload,
    });
    expect(badUpload.statusCode).toBe(415);

    // read-position rejects empty messageId "".
    const emptyReadPos = await built.app.inject({
      method: "PUT",
      url: "/api/bots/scout/read-position",
      headers,
      payload: { messageId: "" },
    });
    expect(emptyReadPos.statusCode).toBe(400);

    const validReadPos = await built.app.inject({
      method: "PUT",
      url: "/api/bots/scout/read-position",
      headers,
      payload: { messageId: "msg-42", scrollTop: 12 },
    });
    expect(validReadPos.statusCode).toBe(200);

    // .mov and .m4a stream inline with nosniff, while HTML stays forced attachment.
    for (const [id, expectedMime, expectedDisp] of [
      ["mov-1", "video/quicktime", "inline; filename*=UTF-8''clip.mov"],
      ["m4a-1", "audio/m4a", "inline; filename*=UTF-8''memo.m4a"],
      ["html-1", "application/octet-stream", "attachment; filename*=UTF-8''page.html"],
    ]) {
      const res = await built.app.inject({ url: `/api/files/${id}`, headers });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe(expectedMime);
      expect(res.headers["content-disposition"]).toBe(expectedDisp);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
  });

  it("enforces validateDisplayFilename in upload() and MAX_UPLOAD_BYTES synchronously in normalizedFiles()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ws-files-ss-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = open();
    const files = fileSigner(store.files.fileKeys());
    const bot: ManagedBotRecord = {
      id: "scout",
      name: "Scout",
      description: "",
      instructions: "",
      harness: "codex",
      model: "m",
      provider: "openai",
      reasoning: "",
      speed: "",
      ownerId: "ada",
      ownerOsUser: "",
      shared: true,
      credentialId: null,
      enabledTools: [],
      enabledSkills: [],
      enabledMcpServers: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const ws = createWorkspaceFileStore({
      workspaceRoot: dir,
      files,
      getBot: (id) => (id === bot.id ? bot : undefined),
      requireBot: () => bot,
      effectiveOsUserFor: () => undefined,
      isDeleting: () => false,
      isClosed: () => false,
      assertOpen: () => {},
      trackPreparation: (_id, work) => work,
    });

    // upload() rejects path separators, dot names, and bidi control chars.
    for (const badName of ["../evil.txt", "a/b.txt", "a\\b.txt", ".", "..", "foo\u202E.txt"]) {
      await expect(
        ws.upload(bot.id, { name: badName, mime: "text/plain", data: Buffer.from("hi") }),
      ).rejects.toThrow(InvalidInput);
    }

    // Create two artifacts: one right at MAX_UPLOAD_BYTES, one 1 byte over (sparse files).
    const okPath = join(ws.artifacts, `${randomUUID()}.bin`);
    const bigPath = join(ws.artifacts, `${randomUUID()}.bin`);
    const linkTarget = join(dir, "target.txt");
    const linkPath = join(ws.artifacts, `${randomUUID()}.txt`);
    await writeFile(okPath, "");
    await truncate(okPath, MAX_UPLOAD_BYTES);
    await writeFile(bigPath, "");
    await truncate(bigPath, MAX_UPLOAD_BYTES + 1);
    await writeFile(linkTarget, "secret");
    await symlink(linkTarget, linkPath);

    const okRef = files.signFile({
      path: okPath,
      name: "exact.bin",
      mime: "application/octet-stream",
      botId: bot.id,
      kind: "artifact",
      version: 1,
    });
    const bigRef = files.signFile({
      path: bigPath,
      name: "huge.bin",
      mime: "application/octet-stream",
      botId: bot.id,
      kind: "artifact",
      version: 1,
    });
    const linkRef = files.signFile({
      path: linkPath,
      name: "link.txt",
      mime: "text/plain",
      botId: bot.id,
      kind: "artifact",
      version: 1,
    });

    expect(ws.normalizedFiles(bot, [okRef])).toEqual([
      {
        id: okRef.id,
        name: "exact.bin",
        mime: "application/octet-stream",
        url: `/api/files/${encodeURIComponent(okRef.id)}`,
      },
    ]);

    // Re-attaching a >20 MiB artifact fails synchronously with file_too_large.
    let caught: unknown;
    try {
      ws.normalizedFiles(bot, [bigRef]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidInput);
    expect(caught).toMatchObject({
      message: "Attachment is too large.",
      code: "file_too_large",
    });

    // Symlinked artifact is also rejected synchronously with file_not_found.
    let linkErr: unknown;
    try {
      ws.normalizedFiles(bot, [linkRef]);
    } catch (error) {
      linkErr = error;
    }
    expect(linkErr).toBeInstanceOf(NotFound);
    expect(linkErr).toMatchObject({ code: "file_not_found" });
  });

  it("shares MIME map, length cap, and display filename validation in artifact-tools", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifact-tools-ss-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = open();
    const files = fileSigner(store.files.fileKeys());
    const tools = createArtifactMcpTools({
      outputDir: join(dir, "out"),
      files,
      resolveWorkspaceDir: () => dir,
    });

    expect(inferArtifactMime("video.mov")).toBe(ARTIFACT_MIME_BY_EXTENSION.mov);
    expect(inferArtifactMime("audio.m4a")).toBe(ARTIFACT_MIME_BY_EXTENSION.m4a);

    const ctx = {
      botId: "scout",
      ownerId: "ada",
      shared: true,
      scheduled: false,
      sessionKey: "s1",
    };
    const res = await tools.callTool(
      ctx,
      "file_share",
      {
        name: "notes.md",
        content: "# Hi",
        mime: "TEXT/MARKDOWN; charset=utf-8",
      },
      new AbortController().signal,
    );
    expect((res.structuredContent?.file as FileRef | undefined)?.mime).toBe("text/markdown");

    await expect(
      tools.callTool(
        ctx,
        "file_share",
        {
          name: "notes.txt",
          content: "hi",
          mime: `text/${"a".repeat(MAX_MIME_LENGTH)}`,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(InvalidInput);

    await expect(
      tools.callTool(
        ctx,
        "file_share",
        { name: "spoof\u202E.txt", content: "hi" },
        new AbortController().signal,
      ),
    ).rejects.toThrow(InvalidInput);
  });
});
