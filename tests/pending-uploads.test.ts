// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearTransfers,
  forgetTransfer,
  holdTransfer,
  interruptedTransfers,
  keepTransfer,
  subscribeTransferUpdates,
} from "../src/app/pending-uploads";
import type { LocalUpload } from "../src/app/storage";

type RecordValue = { id: string } & Record<string, unknown>;

type FakeDbOptions = {
  putError?: (
    value: RecordValue,
  ) => { txError?: DOMException | null; reqError?: DOMException } | null;
};

function createFakeIndexedDb(options: FakeDbOptions = {}) {
  const databases = new Map<string, Map<string, RecordValue>>();
  const modes: IDBTransactionMode[] = [];
  const closeTiming: { closedBeforeTransactionSettled: boolean }[] = [];

  const getStore = (name: string) => {
    let store = databases.get(name);
    if (!store) {
      store = new Map();
      databases.set(name, store);
    }
    return store;
  };

  const fake: Pick<IDBFactory, "open" | "deleteDatabase"> = {
    deleteDatabase(name: string) {
      databases.delete(name);
      return {} as IDBOpenDBRequest;
    },
    open(name: string) {
      const openReq = {
        result: null as unknown as IDBDatabase,
        error: null as DOMException | null,
        onerror: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
      };
      const isNew = !databases.has(name);
      const records = getStore(name);

      queueMicrotask(() => {
        const db = {
          createObjectStore() {
            return {} as IDBObjectStore;
          },
          close() {
            const last = closeTiming[closeTiming.length - 1];
            if (last && !settled) last.closedBeforeTransactionSettled = true;
          },
          transaction(_storeName: string, mode: IDBTransactionMode = "readonly") {
            modes.push(mode);
            settled = false;
            const timing = { closedBeforeTransactionSettled: false };
            closeTiming.push(timing);
            const tx = {
              error: null as DOMException | null,
              oncomplete: null as (() => void) | null,
              onabort: null as (() => void) | null,
              objectStore() {
                return {
                  put(value: RecordValue) {
                    const req = {
                      result: undefined as unknown,
                      error: null as DOMException | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => {
                      const failure = options.putError?.(value) ?? null;
                      if (failure) {
                        req.error = failure.reqError ?? null;
                        tx.error = failure.txError === undefined ? req.error : failure.txError;
                        req.onerror?.();
                        settled = true;
                        tx.onabort?.();
                        return;
                      }
                      records.set(value.id, value);
                      req.result = value.id;
                      settled = true;
                      tx.oncomplete?.();
                    });
                    return req;
                  },
                  delete(id: string) {
                    const req = {
                      result: undefined as unknown,
                      error: null as DOMException | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => {
                      records.delete(id);
                      settled = true;
                      tx.oncomplete?.();
                    });
                    return req;
                  },
                  getAll() {
                    const req = {
                      result: undefined as unknown,
                      error: null as DOMException | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => {
                      req.result = [...records.values()];
                      settled = true;
                      tx.oncomplete?.();
                    });
                    return req;
                  },
                };
              },
            };
            return tx;
          },
        };
        let settled = true;
        openReq.result = db as unknown as IDBDatabase;
        if (isNew) openReq.onupgradeneeded?.();
        openReq.onsuccess?.();
      });

      return openReq as unknown as IDBOpenDBRequest;
    },
  };

  return { databases, modes, closeTiming, fake };
}

function makeUpload(overrides: Partial<LocalUpload> = {}): LocalUpload {
  return {
    id: "u1",
    userId: "alice",
    botId: "ranch",
    file: new File(["gate inspection"], "notes.txt", {
      type: "text/plain",
      lastModified: 1_700_000_000_000,
    }),
    status: "queued",
    phase: { kind: "queued" },
    progress: 0,
    ...overrides,
  };
}

let originalIndexedDb: IDBFactory | undefined;
let originalLocks: LockManager | undefined;
let originalBroadcastChannel: typeof BroadcastChannel | undefined;

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  constructor(public name: string) {
    let group = FakeBroadcastChannel.channels.get(name);
    if (!group) {
      group = new Set();
      FakeBroadcastChannel.channels.set(name, group);
    }
    group.add(this);
  }
  postMessage(data: unknown) {
    if (this.closed) return;
    const group = FakeBroadcastChannel.channels.get(this.name);
    if (!group) return;
    for (const peer of [...group]) {
      if (peer === this || peer.closed) continue;
      peer.onmessage?.({ data } as MessageEvent);
    }
  }
  close() {
    this.closed = true;
    const group = FakeBroadcastChannel.channels.get(this.name);
    group?.delete(this);
    if (group && !group.size) FakeBroadcastChannel.channels.delete(this.name);
  }
}

function createFakeLockManager() {
  const held = new Set<string>();
  const requests: Array<{ name: string; ifAvailable: boolean }> = [];
  const locks = {
    request: vi.fn(
      async (
        name: string,
        optionsOrCallback: LockOptions | ((lock: Lock | null) => unknown),
        maybeCallback?: (lock: Lock | null) => unknown,
      ) => {
        const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
        const callback =
          typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
        const ifAvailable = Boolean(options.ifAvailable);
        requests.push({ name, ifAvailable });
        if (held.has(name)) {
          if (ifAvailable) return callback(null);
          throw new Error(`Unexpected blocking wait on ${name}`);
        }
        held.add(name);
        try {
          return await callback({ name, mode: "exclusive" } as Lock);
        } finally {
          held.delete(name);
        }
      },
    ),
  };
  return { held, requests, locks: locks as unknown as LockManager };
}

beforeEach(() => {
  originalIndexedDb = globalThis.indexedDB;
  originalLocks = globalThis.navigator.locks;
  originalBroadcastChannel = globalThis.BroadcastChannel;
  FakeBroadcastChannel.channels.clear();
});

afterEach(() => {
  if (originalIndexedDb === undefined) {
    Reflect.deleteProperty(globalThis, "indexedDB");
  } else {
    Object.defineProperty(globalThis, "indexedDB", {
      value: originalIndexedDb,
      configurable: true,
      writable: true,
    });
  }
  if (originalLocks === undefined) {
    Reflect.deleteProperty(globalThis.navigator, "locks");
  } else {
    Object.defineProperty(globalThis.navigator, "locks", {
      value: originalLocks,
      configurable: true,
      writable: true,
    });
  }
  if (originalBroadcastChannel === undefined) {
    Reflect.deleteProperty(globalThis, "BroadcastChannel");
  } else {
    Object.defineProperty(globalThis, "BroadcastChannel", {
      value: originalBroadcastChannel,
      configurable: true,
      writable: true,
    });
  }
  vi.restoreAllMocks();
});

function installIndexedDb(fake: Pick<IDBFactory, "open" | "deleteDatabase">) {
  Object.defineProperty(globalThis, "indexedDB", {
    value: fake,
    configurable: true,
    writable: true,
  });
}

describe("pending-uploads", () => {
  it("stores File directly on supporting browsers, preserves order, scopes by user, and closes after settle", async () => {
    const { fake, databases, modes, closeTiming } = createFakeIndexedDb();
    installIndexedDb(fake);

    await keepTransfer(makeUpload({ id: "second" }), 2);
    await keepTransfer(makeUpload({ id: "first" }), 1);
    databases.get("wildbots-uploads-alice")!.set("other-user", {
      id: "other-user",
      userId: "bob",
      botId: "ranch",
      order: 0,
      file: new File(["nope"], "nope.txt", { type: "text/plain" }),
    });
    databases.get("wildbots-uploads-alice")!.set("corrupt", {
      id: "corrupt",
      userId: "alice",
      botId: "ranch",
      order: 3,
      file: "not-a-file",
    });

    const restored = await interruptedTransfers("alice");
    expect(restored.map((item) => item.id)).toEqual(["first", "second"]);
    expect(restored[0]!.file).toBeInstanceOf(File);
    expect(await restored[0]!.file.text()).toBe("gate inspection");
    expect(modes).toEqual(["readwrite", "readwrite", "readonly"]);
    expect(closeTiming.every((entry) => !entry.closedBeforeTransactionSettled)).toBe(true);
  });

  it("falls back to ArrayBuffer when IndexedDB rejects File with UnknownError (WebKit ephemeral mode)", async () => {
    const { fake, databases } = createFakeIndexedDb({
      putError: (value) =>
        value.file instanceof File
          ? {
              reqError: new DOMException(
                "Error preparing Blob/File data to be stored in object store",
                "UnknownError",
              ),
            }
          : null,
    });
    installIndexedDb(fake);

    const file = new File(["gate inspection"], "notes.txt", {
      type: "text/plain",
      lastModified: 1_700_000_000_000,
    });
    const empty = new File([], "empty.txt", { type: "text/plain", lastModified: 123 });
    await keepTransfer(makeUpload({ id: "u1", file }), 2);
    await keepTransfer(makeUpload({ id: "u0", file: empty, prepared: true }), 1);

    const stored = databases.get("wildbots-uploads-alice")!.get("u1")!;
    expect(stored.file).toBeUndefined();
    expect(stored.fileData).toBeDefined();

    const restored = await interruptedTransfers("alice");
    expect(restored.map((item) => item.id)).toEqual(["u0", "u1"]);
    expect(restored[0]!.prepared).toBe(true);
    expect(restored[0]!.file).toBeInstanceOf(File);
    expect(restored[0]!.file.name).toBe("empty.txt");
    expect(restored[0]!.file.size).toBe(0);
    expect(restored[0]!.file.lastModified).toBe(123);

    expect(restored[1]!.file).toBeInstanceOf(File);
    expect(restored[1]!.file.name).toBe("notes.txt");
    expect(restored[1]!.file.type).toBe("text/plain");
    expect(restored[1]!.file.lastModified).toBe(1_700_000_000_000);
    expect(await restored[1]!.file.text()).toBe("gate inspection");
  });

  it("does not fall back on QuotaExceededError and preserves operation.error when transaction.error is null", async () => {
    const quotaError = new DOMException("Storage full", "QuotaExceededError");
    const { fake } = createFakeIndexedDb({
      putError: () => ({ txError: null, reqError: quotaError }),
    });
    installIndexedDb(fake);

    const file = new File(["huge"], "huge.bin", { type: "application/octet-stream" });
    const arrayBufferSpy = vi.spyOn(file, "arrayBuffer");

    let caught: unknown;
    try {
      await keepTransfer(makeUpload({ file }), 1);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).cause).toBe(quotaError);
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });

  it("does not resurrect a transfer forgotten or cleared during the fallback read", async () => {
    const { fake } = createFakeIndexedDb({
      putError: (value) =>
        value.file instanceof File
          ? { reqError: new DOMException("Blob error", "UnknownError") }
          : null,
    });
    installIndexedDb(fake);

    let resolveBuffer!: (value: ArrayBuffer) => void;
    const delayedFile = new File(["secret"], "secret.txt", { type: "text/plain" });
    delayedFile.arrayBuffer = () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveBuffer = resolve;
      });

    const upload = makeUpload({ id: "canceled", file: delayedFile });
    const writing = keepTransfer(upload, 1);
    await vi.waitFor(() => expect(resolveBuffer).toBeTypeOf("function"));

    forgetTransfer(upload);
    resolveBuffer(new TextEncoder().encode("secret").buffer);
    await writing;

    expect(await interruptedTransfers("alice")).toEqual([]);

    let resolveClearBuffer!: (value: ArrayBuffer) => void;
    const clearedFile = new File(["secret2"], "secret2.txt", { type: "text/plain" });
    clearedFile.arrayBuffer = () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveClearBuffer = resolve;
      });

    const clearedUpload = makeUpload({ id: "cleared", file: clearedFile });
    const clearingWrite = keepTransfer(clearedUpload, 2);
    await vi.waitFor(() => expect(resolveClearBuffer).toBeTypeOf("function"));

    clearTransfers("alice");
    resolveClearBuffer(new TextEncoder().encode("secret2").buffer);
    await clearingWrite;

    expect(await interruptedTransfers("alice")).toEqual([]);
  });

  it("skips transfers whose Web Lock is held by another tab and broadcasts removal and clear", async () => {
    const { fake } = createFakeIndexedDb();
    installIndexedDb(fake);
    const { held, locks } = createFakeLockManager();
    Object.defineProperty(globalThis.navigator, "locks", {
      value: locks,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "BroadcastChannel", {
      value: FakeBroadcastChannel,
      configurable: true,
      writable: true,
    });

    await keepTransfer(makeUpload({ id: "live-in-tab-a" }), 1);
    await keepTransfer(makeUpload({ id: "genuinely-interrupted" }), 2);

    // Simulate Tab A holding the Web Lock for its active upload.
    held.add("wildbots-upload-alice-live-in-tab-a");

    const restored = await interruptedTransfers("alice");
    expect(restored.map((item) => item.id)).toEqual(["genuinely-interrupted"]);

    // Verify BroadcastChannel notifies peer tabs on forgetTransfer and clearTransfers.
    const notices: unknown[] = [];
    const peer = new FakeBroadcastChannel("wildbots-uploads-alice");
    peer.onmessage = (event) => notices.push(event.data);

    forgetTransfer(makeUpload({ id: "genuinely-interrupted" }));
    clearTransfers("alice");
    peer.close();

    expect(notices).toEqual([
      { type: "removed", id: "genuinely-interrupted" },
      { type: "cleared" },
    ]);
  });

  it("ref-counts holdTransfer locks and skips held transfers during recovery until released", async () => {
    const { fake } = createFakeIndexedDb();
    installIndexedDb(fake);
    const { held, locks } = createFakeLockManager();
    Object.defineProperty(globalThis.navigator, "locks", {
      value: locks,
      configurable: true,
      writable: true,
    });

    await keepTransfer(makeUpload({ id: "u1" }), 1);
    const releaseA = holdTransfer("alice", "u1");
    const releaseB = holdTransfer("alice", "u1");
    await Promise.resolve();

    expect(held.has("wildbots-upload-alice-u1")).toBe(true);
    expect(await interruptedTransfers("alice")).toEqual([]);

    // Idempotent releaseA leaves the second holder active.
    releaseA();
    releaseA();
    await Promise.resolve();
    expect(await interruptedTransfers("alice")).toEqual([]);

    releaseB();
    await Promise.resolve();
    expect(held.has("wildbots-upload-alice-u1")).toBe(false);
    expect((await interruptedTransfers("alice")).map((item) => item.id)).toEqual(["u1"]);
  });

  it("ignores malformed BroadcastChannel notices and stops delivering after unsubscribe", () => {
    Object.defineProperty(globalThis, "BroadcastChannel", {
      value: FakeBroadcastChannel,
      configurable: true,
      writable: true,
    });
    const received: unknown[] = [];
    const unsubscribe = subscribeTransferUpdates("alice", (notice) => received.push(notice));
    const sender = new FakeBroadcastChannel("wildbots-uploads-alice");

    sender.postMessage(null);
    sender.postMessage({ type: "removed", id: 123 });
    sender.postMessage({ type: "unknown" });
    sender.postMessage({ type: "removed", id: "u1" });
    sender.postMessage({ type: "cleared" });
    unsubscribe();
    sender.postMessage({ type: "removed", id: "u2" });
    sender.close();

    expect(received).toEqual([{ type: "removed", id: "u1" }, { type: "cleared" }]);
  });
});
