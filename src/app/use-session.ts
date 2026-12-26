import { useCallback, useEffect, useInsertionEffect, useRef, useState } from "react";
import type { Bootstrap, Preferences, PreferencesPatch } from "../shared/types";
import {
  AccountChanged,
  ApiError,
  onSessionLost,
  openManagedStream,
  request as apiRequest,
  setCsrf,
} from "../client-api";
import { preferenceQueue, type PreferenceField } from "./preference-queue";
import { prefetchLinkedChat, settleLinkedChat } from "./linked-chat";
import { accountEpoch, accountNamed, accountRefused, rememberChats } from "./account-epoch";
import { reportStream, streamUp } from "./stream-health";
import { useStableCallback } from "./use-stable-callback";

function savePreferencePatch(patch: PreferencesPatch): Promise<Preferences> {
  return apiRequest("PATCH /preferences", { body: patch });
}

/**
 * What a person reads when a preferences save fails. The client's network messages are written for a
 * chat message, which keeps a draft; a preference change has none and has already left the screen.
 */
function refusalMessage(error: Error) {
  if (error instanceof ApiError && error.code === "CONNECTION_UNAVAILABLE")
    return error.status === 504
      ? "The app took too long to answer, so your change may not have saved. If it's missing after a reload, make it again."
      : "Your change didn't save because the app can't be reached. Make it again once you're connected.";
  return `Your change didn't save. ${error.message}`;
}

type SessionEvents = {
  onFirstBootstrap(next: Bootstrap): void;
  /** A preferences save was refused or lost; its change has left the screen. `message` says so in full. */
  onPreferencesRefused(message: string): void;
  /** The open assistant left this person's roster, as when another member made it personal. */
  onBotGone(botId: string): void;
};

/**
 * Dispatched on window when this person's group catalog may have changed: the household stream's
 * `groups` notice, a roster notice, or the stream (re)connecting, since notices sent while it was
 * down are lost.
 */
export const GROUPS_EVENT = "agent-interface:groups";
/** Group chat reads that only cover a notice the stream missed. */
export const GROUP_FALLBACK_POLL_MS = 5 * 60_000;
const groupsChanged = () => window.dispatchEvent(new Event(GROUPS_EVENT));

/**
 * How long after the first stale roster in a row the page keeps showing what each assistant was doing.
 */
export const ROSTER_CARRY_MS = 30_000;

const staleRoster = (next: Bootstrap) => next.bots.some((bot) => bot.activity === "disconnected");
const knowsRoster = (next: Bootstrap) => next.connection.connected;

function rosterFrom(next: Bootstrap, previous: Bootstrap | null, carry: boolean) {
  if (previous?.user.id !== next.user.id) return next.bots;
  if (!carry) return next.bots;
  const before = new Map(previous.bots.map((bot) => [bot.id, bot.activity]));
  return next.bots.map((bot) =>
    bot.activity === "disconnected" && before.has(bot.id)
      ? { ...bot, activity: before.get(bot.id)! }
      : bot,
  );
}

/** A bootstrap this recent already answers a focus or visibility change, such as alt-tabbing back. */
const FRESH_MS = 5_000;
/** How often bootstrap is read while the household stream is live, for changes it does not announce. */
export const BOOTSTRAP_FALLBACK_MS = 5 * 60_000;
/**
 * How long after each bootstrap in a row that failed, found the runtime down, or brought a stale
 * roster the next one is read. After the last wait the 45-second poll takes over.
 */
export const BOOTSTRAP_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;

/**
 * One account generation's session (see account-epoch.ts): the app mounts it again for every
 * transition, so it holds only one account. `start` is "signed-out" after a sign-out this browser
 * saw, which shows sign-in without asking the server.
 */
export function useSession(events: SessionEvents, start: "bootstrap" | "signed-out" = "bootstrap") {
  const handlers = useRef(events);
  const initialDestination = useRef(false);
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [auth, setAuth] = useState(start === "signed-out");
  const [botId, setBotId] = useState(() => new URLSearchParams(location.search).get("bot") || "");
  const [disconnected, setDisconnected] = useState(false);
  /** Whether a bootstrap on this page has found the runtime connected. */
  const [everConnected, setEverConnected] = useState(false);
  const [appUnavailable, setAppUnavailable] = useState(false);
  const [offline, setOffline] = useState(() => navigator.onLine === false);
  const [checkingConnection, setCheckingConnection] = useState(false);
  const bootstrapRequest = useRef<Promise<Bootstrap | null> | null>(null);
  const followUp = useRef<{
    epoch: number;
    promise: Promise<Bootstrap | null>;
    resolve: (value: Bootstrap | null) => void;
  } | null>(null);
  const lastBootstrap = useRef<Bootstrap | null>(null);
  /** The account this generation drew, set as an answer is applied, before it renders. */
  const drawn = useRef<string | undefined>(undefined);
  const lastSuccess = useRef(0);
  const staleSince = useRef<number | undefined>(undefined);
  const carried = useRef(true);
  const bootRef = useRef(boot);
  const botIdRef = useRef(botId);
  const authRef = useRef(auth);
  const misses = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const retryLater = useRef(() => {});
  const mounted = useRef(true);
  const reportPreferencesRefusal = useStableCallback((error: Error) =>
    events.onPreferencesRefused(refusalMessage(error)),
  );
  const [preferencesQueue] = useState(() =>
    preferenceQueue({
      send: savePreferencePatch,
      apply: (saved) =>
        setBoot((previous) => (previous ? { ...previous, preferences: saved } : previous)),
      failed: reportPreferencesRefusal,
      account: () => accountEpoch.current,
    }),
  );
  useInsertionEffect(() => {
    handlers.current = events;
    bootRef.current = boot;
    botIdRef.current = botId;
    authRef.current = auth;
  });

  const cancelFollowUp = useCallback(() => {
    const pending = followUp.current;
    if (!pending) return;
    followUp.current = null;
    pending.resolve(null);
  }, []);

  const refresh = useCallback((): Promise<Bootstrap | null> => {
    const run = (): Promise<Bootstrap | null> => {
      if (bootstrapRequest.current) return bootstrapRequest.current;
      const epoch = accountEpoch.current;
      const marked = preferencesQueue.mark();
      let request!: Promise<Bootstrap | null>;
      request = (async () => {
        let dropFollowUp = false;
        try {
          const next = await apiRequest("GET /bootstrap", { query: { roster: "lean" } });
          if (epoch !== accountEpoch.current || !accountNamed(next.user.id, drawn.current)) {
            dropFollowUp = true;
            return null;
          }
          drawn.current = next.user.id;
          settleLinkedChat(next.user.id);
          const answered = Date.now();
          const well = next.connection.connected && !staleRoster(next);
          staleSince.current = staleRoster(next) ? (staleSince.current ?? answered) : undefined;
          const carry = answered - (staleSince.current ?? answered) < ROSTER_CARRY_MS;
          lastSuccess.current = well ? answered : 0;
          if (!initialDestination.current) {
            initialDestination.current = true;
            handlers.current.onFirstBootstrap(next);
          }
          setCsrf(next.csrfToken ?? "");
          if (knowsRoster(next))
            rememberChats(
              next.user.id,
              next.bots.map((bot) => bot.id),
            );
          const stalePreferences = !preferencesQueue.fresh(marked);
          const unchanged = lastBootstrap.current === next && carried.current === carry;
          lastBootstrap.current = stalePreferences ? null : next;
          carried.current = carry;
          setBoot((previous) =>
            unchanged && previous
              ? previous
              : {
                  ...next,
                  bots: rosterFrom(next, previous, carry),
                  preferences:
                    stalePreferences && previous?.user.id === next.user.id
                      ? previous.preferences
                      : next.preferences,
                },
          );
          setAuth(false);
          setAppUnavailable(false);
          setDisconnected(!next.connection.connected);
          if (next.connection.connected) setEverConnected(true);
          if (well) {
            misses.current = 0;
            clearTimeout(retryTimer.current);
          } else if (!followUp.current) retryLater.current();
          const open = botIdRef.current;
          if (knowsRoster(next) && open && !next.bots.some((bot) => bot.id === open))
            handlers.current.onBotGone(open);
          setBotId((previous) => {
            if (!knowsRoster(next)) return previous;
            if (next.bots.some((bot) => bot.id === previous)) return previous;
            return (
              next.bots.find((bot) => bot.id === next.preferences.defaultBotId)?.id ||
              next.bots[0]?.id ||
              ""
            );
          });
          return next;
        } catch (e) {
          if (epoch !== accountEpoch.current || e instanceof AccountChanged) {
            dropFollowUp = true;
            return null;
          }
          if (e instanceof ApiError && e.status === 401) {
            dropFollowUp = true;
            if (accountRefused(drawn.current !== undefined)) return null;
            setAuth(true);
            setBoot(null);
            setCsrf("");
          } else {
            lastSuccess.current = 0;
            setDisconnected(true);
            setAppUnavailable(true);
            if (!followUp.current) retryLater.current();
          }
          return null;
        } finally {
          if (bootstrapRequest.current === request) bootstrapRequest.current = null;
          const pending = followUp.current;
          if (pending) {
            followUp.current = null;
            if (
              dropFollowUp ||
              !mounted.current ||
              epoch !== accountEpoch.current ||
              pending.epoch !== accountEpoch.current
            ) {
              pending.resolve(null);
            } else {
              void run().then(pending.resolve);
            }
          }
        }
      })();
      bootstrapRequest.current = request;
      return request;
    };
    return run();
  }, [preferencesQueue]);

  const refreshAfterChange = useCallback((): Promise<Bootstrap | null> => {
    if (!mounted.current) return Promise.resolve(null);
    if (!bootstrapRequest.current) return refresh();
    const epoch = accountEpoch.current;
    if (followUp.current) {
      if (followUp.current.epoch === epoch) return followUp.current.promise;
      cancelFollowUp();
    }
    let resolve!: (value: Bootstrap | null) => void;
    const promise = new Promise<Bootstrap | null>((res) => {
      resolve = res;
    });
    followUp.current = { epoch, promise, resolve };
    return promise;
  }, [cancelFollowUp, refresh]);

  useInsertionEffect(() => {
    retryLater.current = () => {
      clearTimeout(retryTimer.current);
      if (!mounted.current) return;
      const wait = BOOTSTRAP_RETRY_MS[misses.current++];
      if (wait === undefined) return;
      retryTimer.current = setTimeout(() => {
        if (authRef.current || document.visibilityState === "hidden" || navigator.onLine === false)
          return;
        void refresh();
      }, wait);
    };
  });

  const reconnect = useCallback(async () => {
    if (checkingConnection) return;
    setCheckingConnection(true);
    try {
      await apiRequest("POST /connection/retry");
      await refresh();
      window.dispatchEvent(new Event("agent-interface:reconnect"));
    } catch {
      lastSuccess.current = 0;
      setDisconnected(true);
      setAppUnavailable(true);
    } finally {
      setCheckingConnection(false);
    }
  }, [checkingConnection, refresh]);

  useEffect(() => {
    mounted.current = true;
    if (start === "bootstrap") {
      prefetchLinkedChat();
      void refresh();
    }
    const id = setInterval(() => {
      if (authRef.current || document.visibilityState === "hidden" || navigator.onLine === false)
        return;
      if (streamUp("household") && Date.now() - lastSuccess.current < BOOTSTRAP_FALLBACK_MS) return;
      void refresh();
    }, 45_000);
    const wake = (skipIfFresh: boolean) => () => {
      setOffline(navigator.onLine === false);
      if (navigator.onLine === false || document.visibilityState === "hidden") return;
      if (skipIfFresh && Date.now() - lastSuccess.current < FRESH_MS) return;
      void refresh();
    };
    const online = wake(false),
      returned = wake(true);
    const lost = () => {
      setOffline(true);
    };
    window.addEventListener("online", online);
    window.addEventListener("offline", lost);
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      mounted.current = false;
      cancelFollowUp();
      clearInterval(id);
      clearTimeout(retryTimer.current);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", lost);
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, [cancelFollowUp, refresh, start]);

  useEffect(() => {
    if (!boot?.user.id || auth) return;
    const stream = openManagedStream({
      path: "/events",
      onChange: () => {
        groupsChanged();
        void refreshAfterChange();
      },
      named: {
        groups: () => {
          groupsChanged();
        },
      },
      options: {
        onHealth: (up) => reportStream("household", up),
        onOpen: (reconnected) => {
          if (
            reconnected ||
            (!bootstrapRequest.current && Date.now() - lastSuccess.current >= FRESH_MS)
          )
            void refresh();
        },
        // A bootstrap already on its way may have been let in before the sign-in ended, so another follows it.
        onRefused: () => void refreshAfterChange(),
      },
    });
    return () => stream.close();
  }, [boot?.user.id, auth, refresh, refreshAfterChange]);

  // A sign-in that ended shows the sign-in screen at once, not at the next poll. The bootstrap decides.
  useEffect(
    () =>
      onSessionLost(() => {
        if (bootRef.current && !authRef.current) void refreshAfterChange();
      }),
    [refreshAfterChange],
  );

  const applyPreferences = (value: Preferences) => preferencesQueue.confirm(value);
  const editPreferences = (
    edit: (value: Preferences) => Preferences,
    chosen: readonly PreferenceField[],
  ) => preferencesQueue.edit(edit, bootRef.current?.preferences, chosen);

  return {
    boot,
    confirmedPreferences: boot ? (preferencesQueue.confirmedCopy() ?? boot.preferences) : undefined,
    auth,
    botId,
    setBotId,
    disconnected,
    everConnected,
    appUnavailable,
    offline,
    checkingConnection,
    identityEpoch: accountEpoch,
    refresh,
    refreshAfterChange,
    reconnect,
    editPreferences,
    applyPreferences,
  };
}
