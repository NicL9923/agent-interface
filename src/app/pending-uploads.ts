import type { LocalUpload } from "./storage";

/** IndexedDB stores the file without base64 expansion. Scope each database to the signed-in member,
 * so a sign-out can drop the queue without enumerating files or touching another member's data. */
const databaseName = (user: string) => "wildbots-uploads-" + user;
const lockName = (user: string, id: string) => "wildbots-upload-" + user + "-" + id;
const channelName = (user: string) => "wildbots-uploads-" + user;
export type TransferNotice = { type: "removed"; id: string } | { type: "cleared" };
type StoredFileData = {
  bytes: ArrayBuffer;
  name: string;
  type: string;
  lastModified: number;
};
type Transfer = Pick<LocalUpload, "id" | "userId" | "botId" | "prepared"> & {
  order: number;
  file?: File;
  fileData?: StoredFileData;
};

// Tracks in-flight writes per user and upload id so a forget/clear/newer write during the
// async ArrayBuffer fallback never gets overwritten or resurrected.
const activeWrites = new Map<string, Map<string, number>>();
let nextWriteToken = 0;

// Ref-counted Web Locks held by this tab while a transfer is preparing, uploading, attaching, or
// being deleted from IndexedDB so another tab does not recover a live transfer as interrupted.
const heldLocks = new Map<string, { count: number; release: () => void }>();

/** Holds a Web Lock for a transfer until the returned release function is called. */
export function holdTransfer(user: string, id: string): () => void {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) return () => {};
  const key = lockName(user, id);
  const existing = heldLocks.get(key);
  if (existing) {
    existing.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      existing.count -= 1;
      if (existing.count <= 0) {
        if (heldLocks.get(key) === existing) heldLocks.delete(key);
        existing.release();
      }
    };
  }
  let releasePromise: (() => void) | undefined;
  let releasedBeforeGrant = false;
  const entry = {
    count: 1,
    release: () => {
      if (releasePromise) releasePromise();
      else releasedBeforeGrant = true;
    },
  };
  heldLocks.set(key, entry);
  void locks
    .request(key, () => {
      if (releasedBeforeGrant) return;
      return new Promise<void>((resolve) => {
        releasePromise = resolve;
      });
    })
    .catch(() => {
      // Web Locks can reject in restricted contexts or on teardown; keep uploads working.
      if (heldLocks.get(key) === entry) heldLocks.delete(key);
    });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.count -= 1;
    if (entry.count <= 0) {
      if (heldLocks.get(key) === entry) heldLocks.delete(key);
      entry.release();
    }
  };
}

async function isTransferLocked(user: string, id: string): Promise<boolean> {
  const key = lockName(user, id);
  if (heldLocks.has(key)) return true;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks?.request) return false;
  try {
    return await locks.request(key, { ifAvailable: true }, (lock) => lock === null);
  } catch {
    return false;
  }
}

function broadcastTransferNotice(user: string, notice: TransferNotice) {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(channelName(user));
    channel.postMessage(notice);
    channel.close();
  } catch {
    // Cross-tab updates are best effort in restricted browsing contexts.
  }
}

/** Subscribes to transfer removal and clear notices broadcast by other tabs for this user. */
export function subscribeTransferUpdates(
  user: string,
  onNotice: (notice: TransferNotice) => void,
): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(channelName(user));
  } catch {
    return () => {};
  }
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (!data || typeof data !== "object" || !("type" in data)) return;
    if (data.type === "removed" && "id" in data && typeof data.id === "string") {
      onNotice({ type: "removed", id: data.id });
    } else if (data.type === "cleared") {
      onNotice({ type: "cleared" });
    }
  };
  return () => {
    channel.onmessage = null;
    channel.close();
  };
}

function beginWrite(user: string, id: string) {
  let userWrites = activeWrites.get(user);
  if (!userWrites) {
    userWrites = new Map();
    activeWrites.set(user, userWrites);
  }
  const token = ++nextWriteToken;
  userWrites.set(id, token);
  return token;
}

function isCurrentWrite(user: string, id: string, token: number) {
  return activeWrites.get(user)?.get(id) === token;
}

function endWrite(user: string, id: string, token?: number) {
  const userWrites = activeWrites.get(user);
  if (!userWrites) return;
  if (token === undefined || userWrites.get(id) === token) userWrites.delete(id);
  if (!userWrites.size) activeWrites.delete(user);
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer || Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

function isBlobStorageError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return (
    cause !== null &&
    typeof cause === "object" &&
    "name" in cause &&
    (cause.name === "UnknownError" || cause.name === "DataCloneError")
  );
}

function restoreFile(entry: Transfer): File | undefined {
  if (entry.file instanceof File) return entry.file;
  const data = entry.fileData;
  if (
    data &&
    isArrayBuffer(data.bytes) &&
    typeof data.name === "string" &&
    typeof data.type === "string" &&
    typeof data.lastModified === "number"
  ) {
    return new File([data.bytes], data.name, { type: data.type, lastModified: data.lastModified });
  }
  return undefined;
}

function transferRequest<T>(
  user: string,
  request: (store: IDBObjectStore) => IDBRequest<T>,
  mode: IDBTransactionMode = "readwrite",
) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open(databaseName(user), 1);
    open.onerror = () =>
      reject(new Error("Could not open the upload queue.", { cause: open.error }));
    open.onupgradeneeded = () => open.result.createObjectStore("files", { keyPath: "id" });
    open.onsuccess = () => {
      const db = open.result;
      try {
        const transaction = db.transaction("files", mode);
        const operation = request(transaction.objectStore("files"));
        let operationError: DOMException | null = null;
        operation.onerror = () => {
          operationError = operation.error;
        };
        transaction.oncomplete = () => {
          db.close();
          resolve(operation.result);
        };
        transaction.onabort = () => {
          db.close();
          reject(
            new Error("Could not save the upload queue.", {
              cause: transaction.error ?? operationError,
            }),
          );
        };
      } catch (error) {
        db.close();
        reject(new Error("Could not access the upload queue.", { cause: error }));
      }
    };
  });
}

export async function keepTransfer(
  { id, botId, userId, file, prepared }: LocalUpload,
  order: number,
) {
  const token = beginWrite(userId, id);
  try {
    try {
      await transferRequest(userId, (store) =>
        store.put({ id, botId, userId, file, prepared, order } satisfies Transfer),
      );
    } catch (error) {
      // Ephemeral WebKit / Safari Private Browsing rejects storing File/Blob directly in IndexedDB
      // with UnknownError; retry with raw bytes in a fresh transaction.
      if (!isBlobStorageError(error)) throw error;
      const bytes = await file.arrayBuffer();
      if (!isCurrentWrite(userId, id, token)) return;
      const fileData: StoredFileData = {
        bytes,
        name: file.name,
        type: file.type,
        lastModified: file.lastModified,
      };
      await transferRequest(userId, (store) =>
        store.put({ id, botId, userId, fileData, prepared, order } satisfies Transfer),
      );
    }
  } finally {
    endWrite(userId, id, token);
  }
}

export function forgetTransfer({ id, userId }: LocalUpload) {
  endWrite(userId, id);
  broadcastTransferNotice(userId, { type: "removed", id });
  if (typeof indexedDB === "undefined") return;
  const release = holdTransfer(userId, id);
  void transferRequest(userId, (store) => store.delete(id))
    .catch(() => {
      // The transfer ID makes a manual retry idempotent even if cleanup failed.
    })
    .finally(release);
}

export function clearTransfers(user: string) {
  activeWrites.delete(user);
  broadcastTransferNotice(user, { type: "cleared" });
  try {
    indexedDB.deleteDatabase(databaseName(user));
  } catch {
    // Storage may be unavailable in private browsing.
  }
}

export async function interruptedTransfers(user: string): Promise<LocalUpload[]> {
  if (typeof indexedDB === "undefined") return [];
  const entries = await transferRequest(
    user,
    (store) => store.getAll() as IDBRequest<Transfer[]>,
    "readonly",
  );
  const candidates = entries
    .flatMap((entry) => {
      if (entry.userId !== user) return [];
      const file = restoreFile(entry);
      return file ? [{ entry, file }] : [];
    })
    .sort((a, b) => a.entry.order - b.entry.order);
  const locked = await Promise.all(candidates.map(({ entry }) => isTransferLocked(user, entry.id)));
  const error = "Upload interrupted. Retry when ready.";
  return candidates
    .filter((_, index) => !locked[index])
    .map(({ entry: { id, userId, botId, prepared }, file }) => ({
      id,
      userId,
      botId,
      file,
      prepared,
      status: "failed",
      error,
      phase: { kind: "failed", error },
      progress: 0,
    }));
}
