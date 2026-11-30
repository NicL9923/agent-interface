import { useRef } from "react";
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
    const url = new URL(String(notification.data?.url ?? "/"), location.origin);
    if (url.searchParams.get("bot") === botId && !url.searchParams.has("routine"))
      notification.close();
  }
}

/**
 * Tells the server which chat this tab shows while someone is using it, so notifications for it
 * stay quiet on every device and the chat counts as read. botId is empty when no chat is on screen.
 */
export function useChatPresence(botId: string | undefined, userId: string | undefined) {
  const genRef = useRef<number | null>(null);
  useActiveWindow({
    enabled: !!botId && !!userId,
    heartbeatMs: HEARTBEAT_MS,
    idleMs: IDLE_MS,
    deps: [botId, userId],
    onUpdate: ({ active, wasActive, attended }) => {
      if (!botId) return;
      if (!wasActive && active) genRef.current = accountGeneration();
      const generation = genRef.current ?? accountGeneration();
      if (active) {
        if (!wasActive) void closeNotifications(botId).catch(() => {});
        report(botId, "active", generation);
      } else if (wasActive) {
        report(botId, attended ? "idle" : "left", generation);
      }
    },
    onLeave: () => {
      if (botId) report(botId, "left", genRef.current ?? accountGeneration());
    },
  });
}
