import { useEffect, useState } from "react";
import { useResource } from "./use-resource";
import type { SavedConversation } from "./storage";
import { offlineOwner, accountStill, accountMark } from "./account-epoch";
import { formatBytes } from "../shared/uploads";
import {
  offlineBudget,
  offlineSize,
  offlineCopy,
  updateCopies,
  type OfflineCopy,
} from "./offline-copies";

function download(blob: Blob, name: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

export default function OfflineCopies({
  bot,
  conversation,
  connected = false,
}: {
  bot?: { id: string; name: string };
  conversation?: SavedConversation | null;
  connected?: boolean;
}) {
  const {
    data,
    setData: setCopies,
    reload,
    error,
  } = useResource<OfflineCopy[]>(typeof indexedDB === "undefined" ? null : "offline-copies", {
    deps: [bot?.id],
    load: () => updateCopies(offlineOwner),
    errorMessage: () => "Offline storage is unavailable in this browser.",
  });
  const copies = data ?? [];
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!data?.length) return;
    const timer = setTimeout(
      () => void reload(),
      Math.max(1, Math.min(...data.map((copy) => copy.expires)) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [data, reload]);
  const shown = copies.filter((copy) => !bot || copy.botId === bot.id);
  if ((!bot && !shown.length) || typeof indexedDB === "undefined") return null;
  const run = (work: () => Promise<OfflineCopy[]>) => {
    if (busy) return;
    setProblem("");
    setBusy(true);
    let mark: number;
    try {
      mark = accountMark();
    } catch {
      setBusy(false);
      setProblem("The signed-in account changed. Open this chat again.");
      return;
    }
    void work()
      .then(
        (rows) => {
          if (accountStill(mark)) setCopies(rows);
        },
        (error: unknown) =>
          setProblem(error instanceof Error ? error.message : "Could not save the copy."),
      )
      .finally(() => setBusy(false));
  };
  function fileChange(copy: OfflineCopy, id: string, add: boolean) {
    run(async () => {
      const mark = accountMark();
      let blob: Blob | undefined;
      if (add) {
        const response = await fetch("/api/files/" + encodeURIComponent(id), {
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
        });
        if (!response.ok) throw new Error("Couldn't download this file. Reconnect and try again.");
        blob = await response.blob();
      }
      return updateCopies(offlineOwner, (rows) => {
        const saved = rows.get(copy.botId);
        if (
          !accountStill(mark) ||
          !saved ||
          saved.expires !== copy.expires ||
          saved.session !== copy.session ||
          !saved.messages.some((message) => message.files?.some((file) => file.id === id))
        )
          throw new Error("Reopen the offline copy and try again.");
        if (blob) saved.files.set(id, blob);
        else saved.files.delete(id);
      });
    });
  }
  return (
    <details className="my-4 rounded-xl border border-line p-3 text-sm">
      <summary className="cursor-pointer font-semibold">
        {bot ? "Keep offline" : "Offline copies"}
      </summary>
      <p className="my-2 text-muted-text">
        Loaded messages stay on this browser for up to seven days. Choose files separately. Signing
        out removes your copies. {formatBytes(offlineSize(copies))} of {formatBytes(offlineBudget)}{" "}
        used.
      </p>
      {(problem || error) && <p role="alert">{problem || error}</p>}
      {bot && !shown.length && (
        <button
          type="button"
          disabled={busy || !connected || !conversation}
          onClick={() => {
            if (conversation)
              run(() =>
                updateCopies(offlineOwner, (rows, current) => {
                  if (conversation.botId !== bot.id || !current.bots.includes(bot.id))
                    throw new Error("This assistant is unavailable.");
                  rows.set(bot.id, offlineCopy(current, bot.id, bot.name, conversation.messages));
                }),
              );
          }}
        >
          Keep this chat offline
        </button>
      )}
      {shown.map((copy) => (
        <section key={copy.botId} className="mt-3 grid gap-2">
          <strong>{copy.name}</strong>
          <small>Expires {new Date(copy.expires).toLocaleString()}</small>
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => updateCopies(offlineOwner, (rows) => rows.delete(copy.botId)))}
          >
            Remove offline copy
          </button>
          {Array.from(
            new Map(
              copy.messages
                .flatMap((message) => message.files ?? [])
                .map((file) => [file.id, file]),
            ).values(),
          ).map((file) => {
            const blob = copy.files.get(file.id);
            return (
              <div
                key={file.id}
                className="flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]"
              >
                {blob ? (
                  <button type="button" onClick={() => download(blob, file.name)}>
                    {file.name} · {formatBytes(blob.size)}
                  </button>
                ) : (
                  file.name
                )}
                <button
                  type="button"
                  disabled={busy || (!blob && !connected)}
                  onClick={() => fileChange(copy, file.id, !blob)}
                >
                  {blob ? "Remove file" : "Download"}
                </button>
              </div>
            );
          })}
          <div className="grid max-h-[45dvh] gap-3 overflow-y-auto [overflow-wrap:anywhere]">
            {copy.messages.map((message) => (
              <div key={message.id}>
                <strong>{message.by}</strong>
                <div className="whitespace-pre-wrap">{message.text}</div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </details>
  );
}
