import { randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { badgeCount, decisionStates } from "../src/app/badge.js";
import { defaultHarness, harnessChoices } from "../src/app/harness.js";
import {
  insertMention as appInsertMention,
  matchMembers as appMatchMembers,
  mentionAt as appMentionAt,
} from "../src/app/mentions.js";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { extractDeliverables } from "../src/server/deliverables.js";
import { fileSigner } from "../src/server/file-signer.js";
import { GroupCoordinator } from "../src/server/group-coordinator.js";
import { createWorkspaceFileStore } from "../src/server/harness/workspace-files.js";
import { inlineUiShell } from "../src/server/inline-ui.js";
import { createArtifactMcpTools, inferArtifactMime } from "../src/server/mcp/artifact-tools.js";
import { Store } from "../src/server/store.js";
import {
  ARTIFACT_MIME_BY_EXTENSION,
  artifactLanguage,
  AUDIO_MIME_TYPES,
  fileKind,
  isMarkdownArtifact,
  SAFE_INLINE_MIME_TYPES,
} from "../src/shared/artifacts.js";
import {
  GROUP_LIMITS,
  isReservedGroupHandle,
  RESERVED_GROUP_HANDLES,
  type GroupRequest,
  type GroupResponse,
} from "../src/shared/collaboration.js";
import { InvalidInput, NotFound } from "../src/shared/errors.js";
import { NATIVE_HARNESS_KINDS, type ManagedBotRecord } from "../src/shared/harness.js";
import { inlineViewsFromText, MAX_INLINE_UI } from "../src/shared/inline-ui.js";
import { messageOrigin } from "../src/shared/message-origin.js";
import { replyCardsFromText } from "../src/shared/reply-cards.js";
import { formatCronDeliveryPrefix } from "../src/shared/routine-runs.js";
import type { Bot, FileRef, Message } from "../src/shared/types.js";
import {
  MAX_MIME_LENGTH,
  MAX_UPLOAD_BYTES,
  normalizeMime,
  validateDisplayFilename,
} from "../src/shared/uploads.js";
import {
  isUncertainVaultStatus,
  secretKey,
  validOrigin,
  validSecretName,
  VAULT_LIMITS,
} from "../src/shared/vault.js";
import { VOICE_MIMES } from "../src/shared/voice.js";
import { botFixture, capabilitiesFixture } from "./helpers/runtime-fixtures.js";
import { fakeRuntime, signIn } from "./helpers/server.js";

const origin = "https://household.example.test";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeConfig() {
  return loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture-client",
    HOUSEHOLD_EMAILS: "ada@example.invalid,sam@example.invalid",
  });
}

function multipartPayload(filename: string, contentType: string, content: string) {
  const boundary = "----WildBotsSingleSourceBoundary";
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

describe("1. Uploads, filenames, and MIME single source", () => {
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
    const built = await createApp(makeConfig(), runtime);
    cleanups.push(() => built.app.close());
    const headers = signIn(built.store, origin, "ada");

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
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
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
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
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

describe("2. Artifacts MIME, CommonMark fences, inline UI, and Deliverables", () => {
  it("aligns AUDIO_MIME_TYPES, SAFE_INLINE_MIME_TYPES, fileKind, VOICE_MIMES, and language helpers", () => {
    for (const mime of AUDIO_MIME_TYPES) {
      expect(SAFE_INLINE_MIME_TYPES.has(mime), mime).toBe(true);
      expect(VOICE_MIMES.has(mime), mime).toBe(true);
      expect(fileKind({ mime }), mime).toBe("audio");
    }
    expect(VOICE_MIMES.has("video/webm")).toBe(true);
    expect(SAFE_INLINE_MIME_TYPES.has("video/quicktime")).toBe(true);
    expect(fileKind({ mime: "video/quicktime" })).toBe("video");
    expect(fileKind({ mime: "audio/m4a; codecs=mp4a" })).toBe("audio");
    expect(SAFE_INLINE_MIME_TYPES.has("text/html")).toBe(false);
    expect(SAFE_INLINE_MIME_TYPES.has("image/svg+xml")).toBe(false);

    expect(artifactLanguage({ name: "script.ts", mime: "text/plain" })).toBe("typescript");
    expect(artifactLanguage({ name: "data", mime: "application/json; charset=utf-8" })).toBe(
      "json",
    );
    expect(isMarkdownArtifact({ name: "README.MD", mime: "text/plain" })).toBe(true);
    expect(isMarkdownArtifact({ name: "doc", mime: "text/markdown; charset=utf-8" })).toBe(true);
    expect(isMarkdownArtifact({ name: "notes.txt", mime: "text/plain" })).toBe(false);
  });

  it("parses wildbots-html and agent-ui using CommonMark fenced code block rules", () => {
    const viewJson = JSON.stringify({ version: 1, title: "Calc", html: "<p>42</p>" });
    const cardJson = JSON.stringify({
      version: 1,
      cards: [
        {
          id: "list1",
          type: "checklist",
          title: "Tasks",
          items: [{ id: "a", text: "Feed horses" }],
        },
      ],
    });

    // Indented 0..3 spaces, tilde fences, longer closing fences, and CRLF are accepted.
    const validViewMd = ["Intro", "   ~~~~wildbots-html", `   ${viewJson}`, "   ~~~~~"].join(
      "\r\n",
    );
    expect(inlineViewsFromText(validViewMd)).toEqual([
      { version: 1, title: "Calc", html: "<p>42</p>" },
    ]);

    const validCardMd = ["Here is a checklist:", "~~~agent-ui", cardJson, "~~~~"].join("\r\n");
    expect(replyCardsFromText(validCardMd).map((c) => c.id)).toEqual(["list1"]);

    // 4-space indented fence, mismatched fence char, shorter closing fence, unclosed fence,
    // extra trailing info string, indented agent-ui inside a list, backtick in backtick info
    // string, and nested fences inside an outer fence are rejected.
    const nestedView = ["````markdown", "```wildbots-html", viewJson, "```", "````"].join("\n");
    expect(inlineViewsFromText(nestedView)).toEqual([]);

    const nestedCard = ["````markdown", "```agent-ui", cardJson, "```", "````"].join("\n");
    expect(replyCardsFromText(nestedCard)).toEqual([]);

    for (const invalidView of [
      `    \`\`\`wildbots-html\n${viewJson}\n    \`\`\``,
      `\`\`\`wildbots-html extra\n${viewJson}\n\`\`\``,
      `\`\`\`wildbots-html\n${viewJson}\n~~~`,
      `\`\`\`\`wildbots-html\n${viewJson}\n\`\`\``,
      `\`\`\`wildbots-html\n${viewJson}`,
      `\`\`\`wildbots-html\`extra\n${viewJson}\n\`\`\``,
    ]) {
      expect(inlineViewsFromText(invalidView), invalidView).toEqual([]);
    }

    for (const invalidCard of [
      `  ~~~agent-ui\n  ${cardJson}\n  ~~~~`,
      `\`\`\`agent-ui json\n${cardJson}\n\`\`\``,
      `    \`\`\`agent-ui\n${cardJson}\n    \`\`\``,
      `\`\`\`agent-ui\n${cardJson}\n~~~`,
      `\`\`\`\`agent-ui\n${cardJson}\n\`\`\``,
      `\`\`\`agent-ui\n${cardJson}`,
      `\`\`\`agent-ui\`extra\n${cardJson}\n\`\`\``,
    ]) {
      expect(replyCardsFromText(invalidCard), invalidCard).toEqual([]);
    }
  });

  it("interpolates inline UI limits into inlineUiShell", () => {
    expect(inlineUiShell).toContain(`event.data.text.slice(0,${MAX_INLINE_UI})`);
    expect(inlineUiShell).toContain(`event.data.html.length > ${MAX_INLINE_UI}`);
  });

  it("skips interim messages, excludes echoed user uploads, and keeps bot files re-attached by the user", () => {
    const userUpload: FileRef = {
      id: "u-photo",
      name: "barn.png",
      mime: "image/png",
      url: "/api/files/u-photo",
    };
    const generatedReport: FileRef = {
      id: "g-report",
      name: "report.md",
      mime: "text/markdown",
      url: "/api/files/g-report",
    };
    const interimView = [
      "```wildbots-html",
      JSON.stringify({ version: 1, title: "Draft View", html: "<p>interim</p>" }),
      "```",
    ].join("\n");
    const finalView = [
      "~~~wildbots-html",
      JSON.stringify({ version: 1, title: "Final View", html: "<p>done</p>" }),
      "~~~",
    ].join("\n");
    const interimCard = [
      "```agent-ui",
      JSON.stringify({
        version: 1,
        cards: [{ id: "tmp", type: "checklist", title: "Temp", items: [{ id: "1", text: "x" }] }],
      }),
      "```",
    ].join("\n");

    const messages: Message[] = [
      { id: "u1", role: "user", text: "Analyze this", files: [userUpload] },
      {
        id: "a-interim",
        role: "assistant",
        interim: true,
        runId: "run-1",
        text: `${interimView}\n${interimCard}`,
      },
      {
        id: "t1",
        role: "tool",
        runId: "run-1",
        text: "",
        files: [userUpload, generatedReport],
        createdAt: "2026-10-01T10:00:00Z",
      },
      {
        id: "a1",
        role: "assistant",
        runId: "run-1",
        text: finalView,
        files: [userUpload],
        createdAt: "2026-10-01T10:00:05Z",
      },
      // User later re-attaches the assistant's generated report to request edits.
      { id: "u2", role: "user", text: "Edit this report", files: [generatedReport] },
    ];

    const items = extractDeliverables("scout", "Scout", messages);
    expect(items.map((item) => [item.kind, item.title, item.messageId])).toEqual([
      ["view", "Final View", "a1"],
      ["file", "report.md", "a1"],
    ]);
  });

  it("keeps older generated files, views, and cards after 130+ messages and still excludes echoed old user uploads", async () => {
    const bots = Array.from({ length: 9 }, (_, i) =>
      botFixture({ id: `bot-${i}`, name: `Bot ${i}` }),
    );
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => bots,
      capabilities: async () => capabilitiesFixture(),
    });
    const built = await createApp(makeConfig(), runtime);
    cleanups.push(() => built.app.close());
    const headers = signIn(built.store, origin, "ada");

    const oldUserUpload: FileRef = {
      id: "old-user-upload",
      name: "receipt.png",
      mime: "image/png",
      url: "/api/files/old-user-upload",
    };
    const generatedPdf: FileRef = {
      id: "old-generated-pdf",
      name: "plan.pdf",
      mime: "application/pdf",
      url: "/api/files/old-generated-pdf",
    };
    const viewText = [
      "```wildbots-html",
      JSON.stringify({ version: 1, title: "Old Calculator", html: "<p>42</p>" }),
      "```",
    ].join("\n");
    const cardText = [
      "```agent-ui",
      JSON.stringify({
        version: 1,
        cards: [
          {
            id: "old-card",
            type: "checklist",
            title: "Old Checklist",
            items: [{ id: "1", text: "Check fence" }],
          },
        ],
      }),
      "```",
    ].join("\n");

    const seed: Message[] = [
      {
        id: "m-user-upload",
        role: "user",
        text: "Please inspect this receipt",
        files: [oldUserUpload],
        createdAt: "2026-10-01T10:00:00Z",
      },
      {
        id: "m-tool-pdf",
        role: "tool",
        runId: "run-pdf",
        text: "saved",
        files: [generatedPdf],
        createdAt: "2026-10-01T10:01:00Z",
      },
      {
        id: "m-assistant-pdf",
        role: "assistant",
        runId: "run-pdf",
        text: "Here is your PDF.",
        createdAt: "2026-10-01T10:01:05Z",
      },
      {
        id: "m-view",
        role: "assistant",
        text: viewText,
        createdAt: "2026-10-01T10:02:00Z",
      },
      {
        id: "m-card",
        role: "assistant",
        text: cardText,
        createdAt: "2026-10-01T10:03:00Z",
      },
      ...Array.from({ length: 135 }, (_, i) => ({
        id: `filler-${i}`,
        role: (i % 2 === 0 ? "tool" : "assistant") as "tool" | "assistant",
        text: `Chatter ${i}`,
        createdAt: new Date(Date.parse("2026-10-01T10:04:00Z") + i * 1000).toISOString(),
      })),
      // Tool echoes the user's old upload far past the 120-message mark: must stay excluded.
      {
        id: "m-echo-tool",
        role: "tool",
        runId: "run-echo",
        text: "echoed",
        files: [oldUserUpload],
        createdAt: "2026-10-01T11:00:00Z",
      },
    ];
    built.store.transcripts.appendMessages("bot-0", seed, "harness");

    let statements = 0;
    const origPrepare = built.store.db.prepare.bind(built.store.db);
    built.store.db.prepare = ((sql: string) => {
      statements++;
      return origPrepare(sql);
    }) as typeof built.store.db.prepare;
    let res;
    try {
      res = await built.app.inject({ method: "GET", url: "/api/deliverables", headers });
    } finally {
      built.store.db.prepare = origPrepare;
    }

    expect(res.statusCode).toBe(200);
    const items = res.json().items as { kind: string; title: string; messageId: string }[];
    expect(items.map((item) => [item.kind, item.title, item.messageId])).toEqual([
      ["card", "Old Checklist", "m-card"],
      ["view", "Old Calculator", "m-view"],
      ["file", "plan.pdf", "m-assistant-pdf"],
    ]);
    // Search by filename also finds the older generated PDF.
    const searched = await built.app.inject({
      method: "GET",
      url: "/api/deliverables?q=plan.pdf",
      headers,
    });
    expect(searched.statusCode).toBe(200);
    expect(searched.json().items.map((item: { title: string }) => item.title)).toEqual([
      "plan.pdf",
    ]);
    // Statement count across nine assistants must not rise past the previous 39-statement budget.
    expect(statements).toBeLessThanOrEqual(39);
  });
});

describe("3. Group chat limits, reserved handles, and mentions single source", () => {
  it("detects reserved group handles case-insensitively", () => {
    for (const handle of [...RESERVED_GROUP_HANDLES, "ALL", "Everyone", " all "]) {
      expect(isReservedGroupHandle(handle), handle).toBe(true);
    }
    expect(isReservedGroupHandle("scout")).toBe(false);
    expect(isReservedGroupHandle("allen")).toBe(false);
  });

  it("enforces GROUP_LIMITS and reserved handles in NativeGroupRepository and GroupCoordinator", async () => {
    const store = new Store(":memory:");
    cleanups.push(() => store.close());
    store.accounts.user({ id: "ada", name: "Ada", email: "ada@example.invalid" });
    store.managedBots.upsertCredential({
      id: "hh-key",
      label: "Key",
      vendor: "openai",
      kind: "api_key",
      allowedHarnesses: ["codex"],
      envVar: "OPENAI_API_KEY",
    });
    const addBot = (id: string) =>
      store.managedBots.upsertManagedBot({
        id,
        name: id,
        description: "",
        instructions: "",
        harness: "codex",
        model: "m",
        provider: "openai",
        reasoning: "",
        speed: "",
        ownerId: "",
        ownerOsUser: "",
        shared: true,
        credentialId: "hh-key",
        enabledTools: [],
        enabledSkills: [],
        enabledMcpServers: [],
      });
    const botIds = Array.from({ length: GROUP_LIMITS.maxMembers + 1 }, (_, i) => `bot-${i + 1}`);
    for (const id of [...botIds, "all"]) addBot(id);

    const repo = store.nativeGroups;

    // 7 members exceeds GROUP_LIMITS.maxMembers (6).
    expect(() =>
      repo.createRoom({
        name: "Too many",
        leadBotId: botIds[0]!,
        memberBotIds: botIds,
        createdBy: "ada",
      }),
    ).toThrow(new RegExp(`Choose ${GROUP_LIMITS.minMembers} to ${GROUP_LIMITS.maxMembers}`));

    // Reserved handle "all" is rejected.
    expect(() =>
      repo.createRoom({
        name: "Reserved",
        leadBotId: "bot-1",
        memberBotIds: ["bot-1", "all"],
        createdBy: "ada",
      }),
    ).toThrow(InvalidInput);

    // 6 members succeeds.
    const room = repo.createRoom({
      name: "Six Pack",
      leadBotId: botIds[0]!,
      memberBotIds: botIds.slice(0, GROUP_LIMITS.maxMembers),
      createdBy: "ada",
    });
    expect(room.memberBotIds).toHaveLength(GROUP_LIMITS.maxMembers);

    // GroupCoordinator enforces GROUP_LIMITS.maxMessage (16_000) for human sends,
    // while keeping bot replies and routine deliveries up to GROUP_LIMITS.maxStoredMessage (20_000).
    let botReplyText = "b".repeat(GROUP_LIMITS.maxMessage + 1_500);
    const coordinator = new GroupCoordinator({
      repository: repo,
      executeTurn: async () => ({ text: botReplyText }),
    });
    expect(() =>
      coordinator.sendHumanMessage(room.id, {
        userId: "ada",
        userName: "Ada",
        text: "x".repeat(GROUP_LIMITS.maxMessage + 1),
      }),
    ).toThrow(new RegExp(`1 to ${GROUP_LIMITS.maxMessage}`));

    const firstTurn = coordinator.sendHumanMessage(room.id, {
      userId: "ada",
      userName: "Ada",
      text: "Long report please",
    });
    await firstTurn.round;
    const afterFirst = repo.listMessages(room.id);
    expect(afterFirst.at(-1)?.text).toHaveLength(GROUP_LIMITS.maxMessage + 1_500);

    botReplyText = "c".repeat(GROUP_LIMITS.maxStoredMessage + 500);
    const secondTurn = coordinator.sendHumanMessage(room.id, {
      userId: "ada",
      userName: "Ada",
      text: "Even longer report",
    });
    await secondTurn.round;
    expect(repo.listMessages(room.id).at(-1)?.text).toHaveLength(GROUP_LIMITS.maxStoredMessage);

    const routineKept = coordinator.deliverRoutineMessage(room.id, {
      routineId: "r-1",
      routineName: "Digest",
      text: "r".repeat(GROUP_LIMITS.maxMessage + 1_500),
    });
    expect(routineKept.message.text).toHaveLength(GROUP_LIMITS.maxMessage + 1_500);

    const routineCapped = coordinator.deliverRoutineMessage(room.id, {
      routineId: "r-2",
      routineName: "Digest",
      text: "r".repeat(GROUP_LIMITS.maxStoredMessage + 500),
    });
    expect(routineCapped.message.text).toHaveLength(GROUP_LIMITS.maxStoredMessage);
  });

  it("rejects reserved handles on PATCH /api/groups/:roomId and uses assistantNotFoundError for missing bots", async () => {
    const botsList: Bot[] = [
      botFixture({ id: "scout", name: "Scout" }),
      botFixture({ id: "sage", name: "Sage" }),
      botFixture({ id: "all", name: "All" }),
      botFixture({ id: "everyone", name: "Everyone" }),
    ];
    const room = {
      room_id: "room-1",
      name: "Porch",
      members: [
        { member_id: "scout", profile: "scout", handle: "scout", display_name: "Scout" },
        { member_id: "sage", profile: "sage", handle: "sage", display_name: "Sage" },
      ],
    };
    const updateCalls: GroupRequest[] = [];
    const runtime = fakeRuntime({
      close: async () => {},
      listBots: async () => botsList,
      routines: async () => [],
      groupRequest: async (req: GroupRequest): Promise<GroupResponse> => {
        if (req.operation === "state") return { room } as unknown as GroupResponse;
        if (req.operation === "update") {
          updateCalls.push(req);
          return { room };
        }
        return { supported: true, canSend: true, rooms: [room] };
      },
    });
    const built = await createApp(makeConfig(), runtime);
    cleanups.push(() => built.app.close());
    const headers = signIn(built.store, origin, "ada");

    for (const reserved of ["all", "everyone"]) {
      const res = await built.app.inject({
        method: "PATCH",
        url: "/api/groups/room-1",
        headers,
        payload: { requestId: randomUUID(), botIds: ["scout", reserved] },
      });
      expect(res.statusCode, reserved).toBe(400);
      expect(res.json().error).toContain("non-reserved");
    }

    const missing = await built.app.inject({
      method: "PATCH",
      url: "/api/groups/room-1",
      headers,
      payload: { requestId: randomUUID(), botIds: ["scout", "ghost"] },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: "assistant_not_found" });
    expect(updateCalls).toHaveLength(0);
  });

  it("exposes working mention helpers through src/app/mentions.ts", () => {
    const found = appMentionAt("Hey @sc", 7);
    expect(found).toEqual({ start: 4, query: "sc" });
    const members = [
      { member_id: "scout", profile: "scout", handle: "scout", display_name: "Trail Scout" },
      { member_id: "sage", profile: "sage", handle: "sage", display_name: "Herb Sage" },
    ];
    expect(appMatchMembers(members, "sc").map((m) => m.handle)).toEqual(["scout"]);
    expect(appInsertMention("Hey @sc", found!, "scout")).toEqual({
      text: "Hey @scout ",
      caret: 11,
    });
  });
});

describe("4. Shared client modules (Vault, Discovery, Message Origin, Badge, Harness)", () => {
  it("validates vault origins, secret names, keys, limits, and uncertain HTTP statuses", () => {
    expect(validOrigin("https://example.com")).toBe(true);
    expect(validOrigin("http://localhost:8080/")).toBe(true);
    expect(validOrigin("https://example.com/login")).toBe(false);
    expect(validOrigin("https://user:pass@example.com")).toBe(false);
    expect(validOrigin("javascript:alert(1)")).toBe(false);

    expect(validSecretName("API_TOKEN.v1-prod")).toBe(true);
    expect(validSecretName("a".repeat(VAULT_LIMITS.secretName))).toBe(true);
    expect(validSecretName("a".repeat(VAULT_LIMITS.secretName + 1))).toBe(false);
    expect(validSecretName("bad name")).toBe(false);
    expect(validSecretName("-leading-dash")).toBe(false);

    expect(secretKey({ name: "K" })).toBe("local:bot:K");
    expect(secretKey({ backend: "headnet", scope: "household", name: "K" })).toBe(
      "headnet:household:K",
    );

    for (const status of [0, 409, 500, 502, 503]) {
      expect(isUncertainVaultStatus(status), String(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422, 429]) {
      expect(isUncertainVaultStatus(status), String(status)).toBe(false);
    }
  });

  it("parses cron prefixes via shared routine-runs patterns", () => {
    const cronPrompt: Message = {
      id: "m1",
      role: "user",
      text: '[Cronjob "Morning check" output — scheduled job, not the user. Review it.]\nAll clear.',
    };
    expect(messageOrigin(cronPrompt)).toEqual({
      kind: "scheduled",
      visibility: "activity",
      title: "Morning check",
    });

    const cronDelivery: Message = {
      id: "m2",
      role: "user",
      text: `${formatCronDeliveryPrefix("Morning check")}\nRain tonight.`,
    };
    expect(messageOrigin(cronDelivery)).toEqual({
      kind: "scheduled",
      visibility: "conversation",
      title: "Scheduled result",
    });
  });

  it("counts open-chat attention and confirmations in app badgeCount without double-counting", () => {
    expect(decisionStates.has("waiting")).toBe(true);
    expect(decisionStates.has("blocked")).toBe(true);

    const bots = [
      botFixture({ id: "open", activity: "working" }),
      botFixture({ id: "waiting", activity: "waiting" }),
    ];

    // No pending decisions on open chat -> only "waiting" counts.
    expect(badgeCount(bots, "open", {}, { botId: "open", attention: [], confirmations: [] })).toBe(
      1,
    );

    // Pending confirmation on open chat counts even while roster activity is still "working".
    expect(
      badgeCount(
        bots,
        "open",
        {},
        {
          botId: "open",
          confirmations: [
            {
              id: "c1",
              botId: "open",
              kind: "send_email",
              title: "Send email",
              summary: "Send email to Sam",
              target: "sam@example.invalid",
              fields: [],
              status: "pending",
              decidedBy: null,
              decisionNote: null,
              createdAt: "2026-10-01T10:00:00Z",
              decidedAt: null,
            },
          ],
        },
      ),
    ).toBe(2);

    // Pending attention on a bot already in decisionStates does NOT double-count.
    expect(
      badgeCount(
        bots,
        "waiting",
        {},
        {
          botId: "waiting",
          attention: [{ id: "a1", kind: "clarify", title: "Confirm option", detail: "Pick one" }],
        },
      ),
    ).toBe(1);
  });

  it("derives harness picker choices and default harness from NATIVE_HARNESS_KINDS", () => {
    const choices = harnessChoices([], undefined);
    expect(choices.map((c) => c.id)).toEqual([...NATIVE_HARNESS_KINDS]);
    expect(defaultHarness({ harnesses: [] })).toBe(NATIVE_HARNESS_KINDS[0]);
    expect(
      defaultHarness({
        harnesses: [{ id: "codex", available: true }],
      }),
    ).toBe("codex");
  });
});
