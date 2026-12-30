import type { Redaction } from "./conversation-view.js";
import { shownMessages } from "./conversation-view.js";
import { publicMessage } from "./harness/conversation-history.js";
import type { Store } from "./store.js";

/** Chats and viewers remembered at once. Each entry holds file IDs only. */
const REMEMBERED = 128;

type Row = { seq: number; all: string[]; visible: string[] };

/**
 * Which files the saved messages before a window carry, and which of those one viewer sees. A page only
 * needs these IDs, and reading and redacting every earlier message for them cost more than the page
 * itself. An answer is reused until a message with files changes or the viewer's redaction does.
 */
export function earlierFileIndex(store: Store) {
  const remembered = new Map<string, { revision: number; rows: Row[] }>();
  return (botId: string, beforeSeq: number, redact: Redaction) => {
    const key = `${botId}\0${redact.key}`;
    const revision = store.transcripts.filesRevision(botId);
    let entry = remembered.get(key);
    if (entry?.revision !== revision) {
      const saved = store.transcripts.listFilesBeforeSeq(botId, Number.MAX_SAFE_INTEGER);
      const shown = shownMessages(store, botId, redact, saved.map(publicMessage));
      const ids = (files: { id: string }[] = []) => files.map((file) => file.id);
      entry = {
        revision,
        rows: saved.map(({ seq, files }, index) => ({
          seq,
          all: ids(files),
          visible: ids(shown[index]?.files),
        })),
      };
    }
    // Reinserted so the least recently read is dropped first.
    remembered.delete(key);
    remembered.set(key, entry);
    if (remembered.size > REMEMBERED) remembered.delete(remembered.keys().next().value!);
    const earlier = entry.rows.filter((row) => row.seq < beforeSeq);
    return {
      all: new Set(earlier.flatMap((row) => row.all)),
      visible: new Set(earlier.flatMap((row) => row.visible)),
    };
  };
}
