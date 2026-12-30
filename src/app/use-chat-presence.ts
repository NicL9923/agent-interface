import { request } from "../client-api";
import { accountGeneration } from "./account-epoch";
import { useActiveWindow } from "./use-active-window";

/** The server forgets a client after 45 seconds without a beat. */
const HEARTBEAT_MS = 15_000;
/** A focused window nobody has touched for this long no longer counts as reading. */
export const IDLE_MS = 5 * 60_000;
// Each tab reports separately, so closing one never ends another's reading. Plain-HTTP previews
// lack randomUUID, and this module loads with the app shell.
const client =
  crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
// One report at a time, so leaving one chat can never land after arriving in the next. A report made
// for an account generation that has ended, including the "left" its unmounting sends, never goes:
// the next account may be signed in by the time it would.
let reports = Promise.resolve();
function report(botId: string, state: "active" | "left" | "idle", generation: number) {
  reports = reports
    .then(() =>
      generation === accountGeneration()
        ? request("PUT /bots/:id/presence", {
            params: { id: botId },
            body: { client, state },
            keepalive: true,
          })
        : undefined,
    )
    .then(
      () => {},
      () => {
        /* Presence expires on its own when a report fails. */
      },
    );
}

/** Closes this browser's notifications for a chat now on screen. Routine results open elsewhere. */
async function closeNotifications(botId: string) {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  for (const notification of (await registration?.getNotifications()) ?? []) {
    const data: unknown = notification.data;
    const rawUrl =
      data && typeof data === "object" && "url" in data && typeof data.url === "string"
        ? data.url
        : "/";
    const url = new URL(rawUrl, location.origin);
    if (url.searchParams.get("bot") === botId && !url.searchParams.has("routine"))
      notification.close();
  }
}

/**
 * Tells the server which chat this tab shows while someone is using it, so notifications for it
 * stay quiet on every device and the chat counts as read. botId is empty when no chat is on screen.
 */
export function useChatPresence(botId: string | undefined, userId: string | undefined) {
  useActiveWindow({
    enabled: !!botId && !!userId,
    heartbeatMs: HEARTBEAT_MS,
    idleMs: IDLE_MS,
    resetKey: botId && userId ? `${userId}\0${botId}` : undefined,
    session: () => {
      const targetBotId = botId;
      let generation: number | null = null;
      return {
        onUpdate: ({ active, wasActive, attended }) => {
          if (!targetBotId) return;
          if (!wasActive && active) generation = accountGeneration();
          const current = generation ?? accountGeneration();
          if (active) {
            if (!wasActive) void closeNotifications(targetBotId).catch(() => {});
            report(targetBotId, "active", current);
          } else if (wasActive) {
            report(targetBotId, attended ? "idle" : "left", current);
          }
        },
        onLeave: () => {
          if (targetBotId) report(targetBotId, "left", generation ?? accountGeneration());
        },
      };
    },
  });
}
