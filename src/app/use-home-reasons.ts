import { request } from "../client-api";
import { questionSummary } from "../shared/questions";
import type { ActivityState, Bot } from "../shared/types";
import type { SavedConversation } from "./storage";
import { pageQuery } from "./conversation-page";
import { useResource } from "./use-resource";

/** Why an assistant stopped, as home shows it beside its state. */
export type HomeReason = {
  /** Something is waiting on this person, whatever the roster calls the state. */
  needs: boolean;
  text: string;
};

const stopped: ReadonlySet<ActivityState> = new Set(["blocked", "waiting", "failed"]);

export function reasonOf(page: SavedConversation): HomeReason | undefined {
  const asked = page.attention?.[0];
  if (asked)
    return { needs: true, text: asked.kind === "clarify" ? questionSummary(asked) : asked.title };
  const approval = page.confirmations?.find((item) => item.status === "pending");
  if (approval) return { needs: true, text: approval.title };
  const detail = page.activity.state === "failed" ? page.activity.detail : undefined;
  return detail ? { needs: false, text: detail } : undefined;
}

/**
 * The reason behind "Needs your help" and "Failed" on home. Only assistants in those states are
 * read, again when their state or latest message changes. A read that fails leaves the state alone.
 * The open chat is already loaded, so its reason comes from there and it is not read twice.
 */
export function useHomeReasons(
  bots: readonly Bot[],
  activity: (bot: Bot) => ActivityState,
  open: { botId?: string; reason?: HomeReason },
) {
  const stateKey = (bot: Bot) => `${activity(bot)}|${bot.lastMessage?.at ?? ""}`;
  const wanted = bots
    .filter((bot) => bot.id !== open.botId && stopped.has(activity(bot)))
    .map((bot) => [bot.id, stateKey(bot)] as const);
  const { data } = useResource(wanted.length ? "home-reasons" : null, {
    deps: [JSON.stringify(wanted)],
    // The same read an opened chat makes, so home shows nothing that chat would not.
    load: async (_, signal) =>
      new Map(
        await Promise.all(
          wanted.map(async ([botId, key]) => {
            const reason = await request("GET /bots/:id/conversation", {
              params: { id: botId },
              query: pageQuery({ turns: 1 }),
              signal,
            }).then(reasonOf, () => undefined);
            return [botId, { key, reason }] as const;
          }),
        ),
      ),
  });
  return (bot: Bot): HomeReason | undefined => {
    if (bot.id === open.botId) return stopped.has(activity(bot)) ? open.reason : undefined;
    const read = data?.get(bot.id);
    // A reason read for an earlier state says nothing about this one.
    return read?.key === stateKey(bot) ? read.reason : undefined;
  };
}
