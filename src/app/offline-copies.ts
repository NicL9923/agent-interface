import type { Message } from "../shared/types";
import { isActivityMessage } from "../shared/message-origin";
import { SESSION_MAX_AGE_MS } from "../shared/session";

export const offlineBudget = 100 * 1024 * 1024;
const database = "wildbots-offline-copies";
export type CopyOwner = { session: string; user: string; bots: string[]; until: number };
export function offlineCopy(
  owner: CopyOwner,
  botId: string,
  name: string,
  messages: Message[],
  now = Date.now(),
) {
  const visible = messages
    .filter(
      (message) =>
        (message.role === "assistant" || message.role === "user") &&
        !message.id.endsWith("-inflight") &&
        !message.toolCall &&
        !isActivityMessage(message),
    )
    .map(({ id, text, sender, role, files }) => ({
      id,
      text,
      by: sender?.name ?? (role === "assistant" ? name : "Household"),
      files: files?.map(({ id, name }) => ({ id, name })),
    }));
  const size = new TextEncoder().encode(JSON.stringify(visible)).byteLength;
  if (size > 2 * 1024 * 1024)
    throw new Error("This chat exceeds 2 MB. Open a smaller window of messages.");
  return {
    session: owner.session,
    user: owner.user,
    botId,
    name,
    messages: visible,
    expires: Math.min(now + SESSION_MAX_AGE_MS, owner.until),
    size,
    files: new Map<string, Blob>(),
  };
}
export type OfflineCopy = ReturnType<typeof offlineCopy>;
export function copyAllowed(copy: OfflineCopy, owner: CopyOwner | null, now = Date.now()) {
  return (
    owner !== null &&
    copy.session === owner.session &&
    copy.user === owner.user &&
    owner.bots.includes(copy.botId) &&
    now < owner.until &&
    now < copy.expires
  );
}
export function offlineSize(copies: OfflineCopy[]) {
  return copies.reduce(
    (sum, copy) =>
      sum +
      copy.size +
      Array.from(copy.files.values()).reduce((bytes, file) => bytes + file.size, 0),
    0,
  );
}

// All edits, including quota checks, run in one transaction across tabs. Blobs are
// structured-cloned by IndexedDB so listing copies never decodes file bodies.
export function updateCopies(
  owner: () => CopyOwner | null,
  edit?: (copies: Map<string, OfflineCopy>, current: CopyOwner) => void,
): Promise<OfflineCopy[]> {
  const expected = owner();
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("chats", { keyPath: "botId" });
    request.onerror = () => reject(new Error("Offline storage is unavailable in this browser."));
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("chats", "readwrite");
      const store = transaction.objectStore("chats");
      let result: OfflineCopy[] = [];
      transaction.onabort = () => reject(new Error("Couldn't update offline storage."));
      transaction.oncomplete = () => resolve(result);
      db.close();
      const rows = store.getAll();
      rows.onsuccess = () => {
        try {
          const current = owner();
          // Storage may complete after another tab signed in. Never copy the old tab's
          // rendered conversation into the new account, even for a shared assistant.
          if (expected?.session !== current?.session || expected?.user !== current?.user)
            throw new Error("The signed-in account changed. Open this chat again.");
          const original = rows.result as OfflineCopy[];
          const kept = new Map(
            original.filter((copy) => copyAllowed(copy, current)).map((copy) => [copy.botId, copy]),
          );
          if (edit) {
            if (!current) throw new Error("Sign in again to keep offline copies.");
            edit(kept, current);
          }
          result = Array.from(kept.values());
          if (offlineSize(result) > offlineBudget)
            throw new Error("Offline storage is full. Remove an offline copy first.");
          for (const copy of original) if (!kept.has(copy.botId)) store.delete(copy.botId);
          if (edit)
            for (const copy of result) {
              if (!copyAllowed(copy, current)) throw new Error("This chat is no longer available.");
              store.put(copy);
            }
        } catch (error) {
          transaction.abort();
          reject(error instanceof Error ? error : new Error("Could not update offline copies."));
        }
      };
    };
  });
}
