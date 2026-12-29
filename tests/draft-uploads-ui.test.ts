// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DRAFT_READY_TIMEOUT_MS, transitionUploadPhase, useDraft } from "../src/app/use-draft";
import * as pendingUploads from "../src/app/pending-uploads";
import { draftKey, localRead, type LocalUpload, type UploadPhase } from "../src/app/storage";
import { request, uploadFile } from "../src/client-api";
import type { FileRef, SavedDraft } from "../src/shared/types";
import { advance, mountRoot } from "./ui-harness";

vi.mock("../src/client-api", async (original) => ({
  ...(await original<typeof import("../src/client-api")>()),
  request: vi.fn(),
  uploadFile: vi.fn(),
  write: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("transitionUploadPhase", () => {
  const fileRef: FileRef = { id: "f1", name: "notes.txt", mime: "text/plain", size: 12 };

  it("walks through queued -> uploading -> uploaded(waiting_draft -> attaching) -> done", () => {
    let phase: UploadPhase = { kind: "queued" };
    phase = transitionUploadPhase(phase, { type: "start_upload" });
    expect(phase).toEqual({ kind: "uploading", progress: 0 });
    phase = transitionUploadPhase(phase, { type: "progress", progress: 0.5 });
    expect(phase).toEqual({ kind: "uploading", progress: 0.5 });
    phase = transitionUploadPhase(phase, { type: "progress", progress: 1 });
    expect(phase).toEqual({ kind: "processing" });
    phase = transitionUploadPhase(phase, { type: "uploaded", fileRef });
    expect(phase).toEqual({ kind: "uploaded", fileRef, attachState: "waiting_draft" });
    phase = transitionUploadPhase(phase, { type: "attaching" });
    expect(phase).toEqual({ kind: "uploaded", fileRef, attachState: "attaching" });
    phase = transitionUploadPhase(phase, { type: "attached" });
    expect(phase).toEqual({ kind: "done" });
  });

  it("preserves fileRef on attach_failed and retries only attach without reverting to queued", () => {
    let phase: UploadPhase = { kind: "uploaded", fileRef, attachState: "waiting_draft" };
    phase = transitionUploadPhase(phase, { type: "attach_failed", error: "Draft timed out" });
    expect(phase).toEqual({
      kind: "uploaded",
      fileRef,
      attachState: "attach_failed",
      error: "Draft timed out",
    });
    phase = transitionUploadPhase(phase, { type: "retry" });
    expect(phase).toEqual({ kind: "uploaded", fileRef, attachState: "waiting_draft" });
  });

  it("transitions uploading -> failed -> queued on retry", () => {
    let phase: UploadPhase = { kind: "uploading", progress: 0.4 };
    phase = transitionUploadPhase(phase, { type: "upload_failed", error: "Network reset" });
    expect(phase).toEqual({ kind: "failed", error: "Network reset" });
    phase = transitionUploadPhase(phase, { type: "retry" });
    expect(phase).toEqual({ kind: "queued" });
  });
});

describe("useDraft per-bot upload queue and retry guards", () => {
  it("double-clicking retryUpload synchronously in one tick issues only one POST /uploads", async () => {
    const emptyDraft: SavedDraft = {
      text: "",
      attachments: [],
      revision: 1,
      reason: "edit",
      sentRevision: 0,
    };
    vi.mocked(request).mockImplementation(async (route) => {
      if (route === "GET /bots/:id/draft") return emptyDraft as never;
      throw new Error(`Unexpected request: ${String(route)}`);
    });

    let resolveRetryUpload!: (file: FileRef) => void;
    let uploadCalls = 0;
    vi.mocked(uploadFile).mockImplementation(() => {
      uploadCalls++;
      if (uploadCalls === 1) {
        return Promise.reject(new Error("Upload failed"));
      }
      return new Promise((resolve) => {
        resolveRetryUpload = resolve;
      }) as never;
    });

    let draftApi!: ReturnType<typeof useDraft>;
    function Harness() {
      const identityEpoch = useRef(0);
      draftApi = useDraft({
        botId: "a",
        userId: "one",
        identityEpoch,
        setError: vi.fn(),
      });
      return null;
    }

    const ui = mountRoot();
    await ui.render(createElement(Harness));
    expect(draftApi.draftReady).toBe(true);

    const file = new File(["hello"], "hello.txt", { type: "text/plain" });
    await act(async () => {
      draftApi.upload([file], "a");
    });
    expect(uploadCalls).toBe(1);
    expect(draftApi.uploads).toHaveLength(1);
    expect(draftApi.uploads[0].status).toBe("failed");

    const uploadId = draftApi.uploads[0].id;
    await act(async () => {
      // Rapid double-click Retry before React commits state updates
      draftApi.retryUpload(uploadId);
      draftApi.retryUpload(uploadId);
    });
    expect(uploadCalls).toBe(2);
    expect(vi.mocked(uploadFile).mock.calls.map((call) => call[2]?.uploadId)).toEqual([
      uploadId,
      uploadId,
    ]);

    await act(async () => {
      resolveRetryUpload({ id: "file-1", name: "hello.txt", mime: "text/plain", size: 5 });
    });
    expect(draftApi.uploads).toHaveLength(0);
    expect(draftApi.draftSource.get().attachments).toEqual([
      expect.objectContaining({ id: "file-1", name: "hello.txt" }),
    ]);
  });

  it("unready Bot A draft times out into attach_failed, never blocks Bot B uploads, and retry attaches without re-uploading", async () => {
    vi.useFakeTimers();
    let resolveBotADraft!: (value: SavedDraft) => void;
    const emptyDraft: SavedDraft = {
      text: "",
      attachments: [],
      revision: 1,
      reason: "edit",
      sentRevision: 0,
    };
    const putBodies: Array<{ botId: string; attachments: FileRef[] }> = [];
    vi.mocked(request).mockImplementation((route, options) => {
      const params = options?.params as { id?: string } | undefined;
      if (route === "GET /bots/:id/draft") {
        const id = params?.id ?? "";
        if (id === "a") {
          return new Promise<SavedDraft>((resolve) => {
            resolveBotADraft = resolve;
          }) as never;
        }
        return Promise.resolve(emptyDraft) as never;
      }
      if (route === "PUT /bots/:id/draft") {
        const id = params?.id ?? "";
        const body = (options as unknown as { body: { attachments: FileRef[] } }).body;
        putBodies.push({ botId: id, attachments: body.attachments });
        return Promise.resolve({
          ...emptyDraft,
          attachments: body.attachments,
          revision: 2,
        }) as never;
      }
      throw new Error(`Unexpected request: ${String(route)}`);
    });

    const uploadUrls: string[] = [];
    vi.mocked(uploadFile).mockImplementation(async (url, file) => {
      uploadUrls.push(url);
      const id = url.includes("/bots/a/") ? "file-a" : "file-b";
      return { id, name: file.name, mime: file.type, size: file.size } as never;
    });

    let draftApi!: ReturnType<typeof useDraft>;
    function Harness({ botId }: { botId: string }) {
      const identityEpoch = useRef(0);
      draftApi = useDraft({
        botId,
        userId: "one",
        identityEpoch,
        setError: vi.fn(),
      });
      return null;
    }

    const ui = mountRoot();
    await ui.render(createElement(Harness, { botId: "a" }));
    expect(draftApi.draftReady).toBe(false);

    // Start upload for Bot A (whose draft is still unready) and Bot B concurrently.
    await act(async () => {
      draftApi.upload([new File(["a"], "a.txt", { type: "text/plain" })], "a");
      draftApi.upload([new File(["b"], "b.txt", { type: "text/plain" })], "b");
    });
    await advance(0);

    // Bot B's upload and off-bot attach completed immediately despite Bot A waiting on its unready draft!
    expect(uploadUrls).toEqual(["/bots/a/uploads", "/bots/b/uploads"]);
    expect(putBodies).toEqual([
      { botId: "b", attachments: [expect.objectContaining({ id: "file-b", name: "b.txt" })] },
    ]);

    // Bot A is waiting on its draft
    expect(draftApi.uploads).toHaveLength(1);
    expect(draftApi.uploads[0]).toMatchObject({
      status: "uploaded",
      attachState: "waiting_draft",
      fileRef: expect.objectContaining({ id: "file-a" }),
    });

    // Advance past bounded timeout -> transitions cleanly to attach_failed
    await advance(DRAFT_READY_TIMEOUT_MS + 50);
    expect(draftApi.uploads[0]).toMatchObject({
      status: "uploaded",
      attachState: "attach_failed",
      fileRef: expect.objectContaining({ id: "file-a" }),
    });

    // Now Bot A's draft finishes loading; retrying attaches file-a WITHOUT re-uploading!
    await act(async () => {
      resolveBotADraft(emptyDraft);
    });
    expect(draftApi.draftReady).toBe(true);

    const botAUploadId = draftApi.uploads[0].id;
    await act(async () => {
      draftApi.retryUpload(botAUploadId);
    });
    await advance(0);

    // Still only 1 POST /bots/a/uploads (never re-uploaded!)
    expect(uploadUrls.filter((url) => url === "/bots/a/uploads")).toHaveLength(1);
    expect(draftApi.uploads).toHaveLength(0);
    expect(draftApi.draftSource.get().attachments).toEqual([
      expect.objectContaining({ id: "file-a", name: "a.txt" }),
    ]);
  });

  it("leaves another assistant's draft alone when the account changes while that draft loads", async () => {
    const saved: SavedDraft = {
      text: "",
      attachments: [],
      revision: 1,
      reason: "edit",
      sentRevision: 0,
    };
    let loaded!: (value: SavedDraft) => void;
    const writes: string[] = [];
    vi.mocked(request).mockImplementation((route, options) => {
      const id = (options?.params as { id?: string } | undefined)?.id;
      if (route === "GET /bots/:id/draft")
        return (
          id === "a"
            ? new Promise<SavedDraft>((resolve) => (loaded = resolve))
            : Promise.resolve(saved)
        ) as never;
      if (route === "PUT /bots/:id/draft") {
        writes.push(id!);
        return Promise.resolve(saved) as never;
      }
      throw new Error(`Unexpected request: ${String(route)}`);
    });
    vi.mocked(uploadFile).mockResolvedValue({
      id: "file-a",
      name: "a.txt",
      mime: "text/plain",
      size: 1,
    } as never);
    const identityEpoch = { current: 0 };
    let draftApi!: ReturnType<typeof useDraft>;
    function Harness() {
      draftApi = useDraft({ botId: "b", userId: "one", identityEpoch, setError: vi.fn() });
      return null;
    }
    await mountRoot().render(createElement(Harness));

    // A file for assistant a, which is not on screen, needs a's saved draft first.
    await act(async () => {
      draftApi.upload([new File(["a"], "a.txt", { type: "text/plain" })], "a");
    });
    // a's draft was asked for, so the answer below is the one that arrives too late.
    expect(loaded).toBeTypeOf("function");
    identityEpoch.current++;
    await act(async () => loaded(saved));

    expect(writes).toEqual([]);
    expect(localRead(draftKey("one", "a"))).toBeFalsy();
  });

  it("holds a Web Lock while uploading and drops stale recovered chips on BroadcastChannel removal or clear", async () => {
    const emptyDraft: SavedDraft = {
      text: "",
      attachments: [],
      revision: 1,
      reason: "edit",
      sentRevision: 0,
    };
    vi.mocked(request).mockImplementation(async (route) => {
      if (route === "GET /bots/:id/draft") return emptyDraft as never;
      throw new Error(`Unexpected request: ${String(route)}`);
    });

    const originalLocks = globalThis.navigator.locks;
    const originalChannel = globalThis.BroadcastChannel;
    const heldLocks = new Set<string>();
    const fakeLocks = {
      request: vi.fn(
        async (
          name: string,
          optionsOrCallback: LockOptions | ((lock: Lock | null) => unknown),
          maybeCallback?: (lock: Lock | null) => unknown,
        ) => {
          const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
          const callback =
            typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
          if (heldLocks.has(name)) {
            if (options.ifAvailable) return callback(null);
            throw new Error(`Unexpected wait on ${name}`);
          }
          heldLocks.add(name);
          try {
            return await callback({ name, mode: "exclusive" } as Lock);
          } finally {
            heldLocks.delete(name);
          }
        },
      ),
    };
    class FakeBroadcastChannel {
      static peers = new Map<string, Set<FakeBroadcastChannel>>();
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(public name: string) {
        let group = FakeBroadcastChannel.peers.get(name);
        if (!group) FakeBroadcastChannel.peers.set(name, (group = new Set()));
        group.add(this);
      }
      postMessage(data: unknown) {
        for (const peer of [...(FakeBroadcastChannel.peers.get(this.name) ?? [])]) {
          if (peer !== this) peer.onmessage?.({ data } as MessageEvent);
        }
      }
      close() {
        FakeBroadcastChannel.peers.get(this.name)?.delete(this);
      }
    }
    Object.defineProperty(globalThis.navigator, "locks", {
      value: fakeLocks,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "BroadcastChannel", {
      value: FakeBroadcastChannel,
      configurable: true,
      writable: true,
    });

    const recovered: LocalUpload[] = [
      {
        id: "rec-1",
        userId: "one",
        botId: "a",
        file: new File(["old"], "old.txt", { type: "text/plain" }),
        status: "failed",
        error: "Upload interrupted. Retry when ready.",
        phase: { kind: "failed", error: "Upload interrupted. Retry when ready." },
        progress: 0,
      },
      {
        id: "rec-2",
        userId: "one",
        botId: "a",
        file: new File(["old2"], "old2.txt", { type: "text/plain" }),
        status: "failed",
        error: "Upload interrupted. Retry when ready.",
        phase: { kind: "failed", error: "Upload interrupted. Retry when ready." },
        progress: 0,
      },
    ];
    let resolveInterrupted!: (files: LocalUpload[]) => void;
    const interruptedSpy = vi
      .spyOn(pendingUploads, "interruptedTransfers")
      .mockImplementation(
        () => new Promise<LocalUpload[]>((resolve) => (resolveInterrupted = resolve)),
      );

    let finishUpload!: (file: FileRef) => void;
    vi.mocked(uploadFile).mockImplementation(
      () => new Promise((resolve) => (finishUpload = resolve)) as never,
    );

    try {
      let draftApi!: ReturnType<typeof useDraft>;
      function Harness() {
        const identityEpoch = useRef(0);
        draftApi = useDraft({
          botId: "a",
          userId: "one",
          identityEpoch,
          setError: vi.fn(),
        });
        return null;
      }

      const ui = mountRoot();
      await ui.render(createElement(Harness));

      // Remove rec-1 BEFORE interruptedTransfers resolves, so it is filtered on arrival.
      const peer = new FakeBroadcastChannel("wildbots-uploads-one");
      await act(async () => {
        peer.postMessage({ type: "removed", id: "rec-1" });
        resolveInterrupted(recovered);
      });
      expect(draftApi.uploads.map((item) => item.id)).toEqual(["rec-2"]);

      // Start an active upload and confirm its Web Lock is held while in flight.
      await act(async () => {
        draftApi.upload([new File(["live"], "live.txt", { type: "text/plain" })], "a");
      });
      const liveId = draftApi.uploads.find((item) => item.file.name === "live.txt")!.id;
      expect(heldLocks.has(`wildbots-upload-one-${liveId}`)).toBe(true);

      // Broadcast removal drops rec-2 without touching the active live upload.
      await act(async () => {
        peer.postMessage({ type: "removed", id: "rec-2" });
      });
      expect(draftApi.uploads.map((item) => item.id)).toEqual([liveId]);

      // Completing the upload releases its Web Lock.
      await act(async () => {
        finishUpload({ id: "file-live", name: "live.txt", mime: "text/plain", size: 4 });
      });
      await Promise.resolve();
      expect(heldLocks.has(`wildbots-upload-one-${liveId}`)).toBe(false);
      expect(draftApi.uploads).toHaveLength(0);
      peer.close();
    } finally {
      interruptedSpy.mockRestore();
      if (originalLocks === undefined) Reflect.deleteProperty(globalThis.navigator, "locks");
      else
        Object.defineProperty(globalThis.navigator, "locks", {
          value: originalLocks,
          configurable: true,
          writable: true,
        });
      if (originalChannel === undefined) Reflect.deleteProperty(globalThis, "BroadcastChannel");
      else
        Object.defineProperty(globalThis, "BroadcastChannel", {
          value: originalChannel,
          configurable: true,
          writable: true,
        });
    }
  });
});
