import type { LocalUpload } from "./storage";

/** IndexedDB stores the file without base64 expansion. Scope each database to the signed-in member,
 * so a sign-out can drop the queue without enumerating files or touching another member's data. */
const databaseName = (user: string) => "wildbots-uploads-" + user;
type Transfer = Pick<LocalUpload, "id" | "userId" | "botId" | "file" | "prepared"> & {
  order: number;
};

function transferRequest<T>(user: string, request: (store: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open(databaseName(user), 1);
    open.onerror = () =>
      reject(new Error("Could not open the upload queue.", { cause: open.error }));
    open.onupgradeneeded = () => open.result.createObjectStore("files", { keyPath: "id" });
    open.onsuccess = () => {
      const db = open.result;
      try {
        const transaction = db.transaction("files", "readwrite");
        const operation = request(transaction.objectStore("files"));
        transaction.oncomplete = () => resolve(operation.result);
        transaction.onabort = () =>
          reject(new Error("Could not save the upload queue.", { cause: transaction.error }));
      } catch (error) {
        reject(new Error("Could not access the upload queue.", { cause: error }));
      } finally {
        db.close();
      }
    };
  });
}

export function keepTransfer({ id, botId, userId, file, prepared }: LocalUpload, order: number) {
  return transferRequest(userId, (store) =>
    store.put({ id, botId, userId, file, prepared, order } satisfies Transfer),
  );
}

export function forgetTransfer({ id, userId }: LocalUpload) {
  if (typeof indexedDB === "undefined") return;
  void transferRequest(userId, (store) => store.delete(id)).catch(() => {
    // The transfer ID makes a manual retry idempotent even if cleanup failed.
  });
}

export function clearTransfers(user: string) {
  try {
    indexedDB.deleteDatabase(databaseName(user));
  } catch {
    // Storage may be unavailable in private browsing.
  }
}

export async function interruptedTransfers(user: string): Promise<LocalUpload[]> {
  if (typeof indexedDB === "undefined") return [];
  const entries: Transfer[] = await transferRequest(user, (store) => store.getAll());
  const error = "Upload interrupted. Retry when ready.";
  return entries
    .filter((item) => item.userId === user && item.file instanceof File)
    .sort((a, b) => a.order - b.order)
    .map(({ id, userId, botId, file, prepared }) => ({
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
