import { useLayoutEffect } from "react";
import type { Bot, Preferences } from "../shared/types";
import { useStableCallback } from "./use-stable-callback";
export type View = "conversation" | "today" | "group" | "find" | "outputs" | "lists";
export type SettingsTab = "profile" | "behavior" | "access" | "automation" | "memory";
/** An assistant's terminal card opened the shell; each opening is a new number. The command is pasted once, never run. */
export type TerminalOpening = { at: number; command?: string };
// Modal overlays. Only one can be interactive at a time.
export type Panel =
  | {
      kind: "preferences";
      destination?:
        | { kind: "following" }
        | { kind: "accounts" }
        | { kind: "section"; id: string }
        | { kind: "signout" }
        | undefined;
    }
  | { kind: "usage" }
  | { kind: "integrations"; botId?: string | undefined }
  /** take asks the desktop to take control once it connects; each request is a new number. */
  | {
      kind: "computer";
      tab?: "desktop" | "terminal" | undefined;
      take?: number | undefined;
      terminal?: TerminalOpening | undefined;
    }
  | {
      kind: "settings";
      bot: Bot | "new";
      initialTab?: SettingsTab | undefined;
      fromMain?: boolean | undefined;
    }
  | { kind: "details"; botId: string; newSection?: boolean | undefined }
  | { kind: "routine"; botId: string; routineId: string; resultId?: string | undefined }
  | { kind: "braindump" }
  | { kind: "channel-create" };
const views: View[] = ["today", "find", "outputs", "lists"];
/** A group chat opens by `?view=group&room=<id>`. */
export function initialRoom() {
  const query = new URLSearchParams(location.search);
  return query.get("view") === "group" ? (query.get("room") ?? "") : "";
}
export function initialView(): View {
  const view = new URLSearchParams(location.search).get("view");
  if (view === "group") return initialRoom() ? "group" : "conversation";
  return views.find((item) => item === view) ?? "conversation";
}
export function initialPanel(): Panel | null {
  const query = new URLSearchParams(location.search);
  if (query.get("braindump") === "1") return { kind: "braindump" };
  // A reconnect notification opens the model accounts.
  if (query.get("view") === "accounts")
    return { kind: "preferences", destination: { kind: "accounts" } };
  if (query.get("computer") === "1")
    return query.get("computerTab") === "terminal"
      ? { kind: "computer", tab: "terminal" }
      : { kind: "computer" };
  return query.get("routine") && query.get("bot")
    ? { kind: "routine", botId: query.get("bot")!, routineId: query.get("routine")! }
    : null;
}
/** Whether the first URL names a destination, such as a notification link. */
export function hasDestination() {
  const query = new URLSearchParams(location.search);
  return ["bot", "view", "routine", "computer", "braindump"].some((key) => query.has(key));
}
// An explicit destination in the first URL wins over the start page preference.
export function startsOnToday({ startPage, defaultBotId }: Preferences) {
  return (
    !hasDestination() && (startPage === "today" || (startPage !== "assistant" && !defaultBotId))
  );
}
/** Keeps the address naming what the screen shows. Returns the write itself, for a pop that restores an older address. */
export function useUrlSync(
  view: View,
  panel: Panel | null,
  botId: string,
  userId?: string,
  roomId = "",
) {
  const routineId = panel?.kind === "routine" ? panel.routineId : null;
  const panelKind = panel?.kind ?? null;
  const sync = useStableCallback(() => {
    const url = new URL(location.href);
    if (view === "conversation") url.searchParams.delete("view");
    else url.searchParams.set("view", view);
    if (view === "group" && roomId) url.searchParams.set("room", roomId);
    else url.searchParams.delete("room");
    if (routineId !== null) url.searchParams.set("routine", routineId);
    else url.searchParams.delete("routine");
    // Strip one-shot deep-link triggers once handled so reloading doesn't re-open dialogs.
    if (panel?.kind !== "braindump") url.searchParams.delete("braindump");
    if (panel?.kind !== "computer") {
      url.searchParams.delete("computer");
      url.searchParams.delete("computerTab");
    }
    if (view !== "today") url.searchParams.delete("reminder");
    if (view !== "find") url.searchParams.delete("tab");
    if (view !== "outputs") url.searchParams.delete("kind");
    if (botId && userId) url.searchParams.set("bot", botId);
    // Replaces, never pushes: switching chats stays one history entry. The entry's state is kept (see history-nav.ts).
    history.replaceState(history.state, "", url);
  });
  useLayoutEffect(sync, [sync, view, panelKind, routineId, botId, userId, roomId]);
  return sync;
}
/** A reminder a link focuses on Today: `/?view=today&reminder=<id>`. */
export function initialReminder() {
  const query = new URLSearchParams(location.search);
  return query.get("view") === "today" ? query.get("reminder") || undefined : undefined;
}
/** Once Today has handled the reminder link, drop it from the address so a reload opens cleanly. */
export function clearReminderParam() {
  const url = new URL(location.href);
  if (!url.searchParams.has("reminder")) return;
  url.searchParams.delete("reminder");
  history.replaceState(history.state, "", url);
}
/** A message a link opens the live conversation at: `?bot=<id>&message=<messageId>`. */
export function initialMessage() {
  const query = new URLSearchParams(location.search);
  const botId = query.get("bot"),
    messageId = query.get("message");
  return botId && messageId ? { botId, messageId } : null;
}
/** Once the conversation has opened, the message stays out of the address, so a reload opens at the latest. */
export function clearMessageParam() {
  const url = new URL(location.href);
  if (!url.searchParams.has("message")) return;
  url.searchParams.delete("message");
  history.replaceState(history.state, "", url);
}
