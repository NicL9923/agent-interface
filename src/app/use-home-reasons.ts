import { useEffect, useRef } from "react";
import { request } from "../client-api";
import { questionSummary } from "../shared/questions";
import type { ActivityState, Bot } from "../shared/types";
import { accountEpoch } from "./account-epoch";
import type { SavedConversation } from "./storage";
import { pageQuery } from "./conversation-page";
import { useResource } from "./use-resource";

/** Why an assistant stopped, as home shows it beside its state. */
export type HomeReason = {
  /** Something is waiting on this person, whatever the roster calls the state. */
  needs: boolean;
  text: string;
};

type CachedReason = { key: string; reason: HomeReason | undefined };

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
  const cached = useRef<{ epoch: number; entries: Map<string, CachedReason> }>({
    epoch: -1,
    entries: new Map(),
  });
  const stateKey = (bot: Bot) => `${activity(bot)}|${bot.lastMessage?.at ?? ""}`;
  const wanted = bots
    .filter((bot) => bot.id !== open.botId && stopped.has(activity(bot)))
    .map((bot) => [bot.id, stateKey(bot)] as const);
  const epoch = accountEpoch.current;
  useEffect(() => {
    if (!wanted.length) cached.current.entries.clear();
  }, [wanted.length]);
  const { data } = useResource(wanted.length ? "home-reasons" : null, {
    deps: [epoch, JSON.stringify(wanted)],
    // The same read an opened chat makes, so home shows nothing that chat would not.
    load: async (_, signal) => {
      if (cached.current.epoch !== epoch) {
        cached.current.epoch = epoch;
        cached.current.entries.clear();
      }
      const entries = cached.current.entries;
      const wantedIds = new Set(wanted.map(([id]) => id));
      for (const id of entries.keys()) {
        if (!wantedIds.has(id)) entries.delete(id);
      }
      return new Map(
        await Promise.all(
          wanted.map(async ([botId, key]) => {
            const kept = entries.get(botId);
            if (kept && kept.key === key) return [botId, kept] as const;
            try {
              const page = await request("GET /bots/:id/conversation", {
                params: { id: botId },
                query: pageQuery({ turns: 1 }),
                signal,
              });
              const entry: CachedReason = { key, reason: reasonOf(page) };
              if (cached.current.epoch === epoch) entries.set(botId, entry);
              return [botId, entry] as const;
            } catch {
              return [botId, { key, reason: undefined }] as const;
            }
          }),
        ),
      );
    },
  });
  return (bot: Bot): HomeReason | undefined => {
    if (bot.id === open.botId) return stopped.has(activity(bot)) ? open.reason : undefined;
    const read = data?.get(bot.id);
    // A reason read for an earlier state says nothing about this one.
    return read?.key === stateKey(bot) ? read.reason : undefined;
  };
}
