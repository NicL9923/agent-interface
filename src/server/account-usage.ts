import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { visibleBots } from "./bot-access.js";
import { mapLimit } from "./concurrency.js";
import type { ProviderAccountsService } from "./provider-accounts.js";
import {
  probeNativeAccountUsage,
  type ProviderUsageAccountTarget,
  type ProviderUsageProbeResult,
} from "./provider-usage.js";
import type { Store } from "./store.js";
import type { Runtime } from "../shared/types.js";
import type { AccountSnapshot, UsageAccount } from "../shared/account-usage.js";
import { harnessProvider, tightestWindow } from "../shared/account-usage.js";

/** Limits move in minutes, and every read asks the provider, so one answer serves everyone for a minute. */
export const USAGE_KEPT_MS = 60_000;
/** Refresh may ask again sooner, but not more often than this, however many people press it. A failed read is kept this long. */
export const USAGE_REFRESH_MS = 15_000;
/** Answers nobody has asked for in this long are dropped, so removed assistants and replaced credentials do not pile up. */
export const USAGE_FORGET_MS = 10 * 60_000;
/**
 * A good read stands in for failed ones only until reads have been failing this long. Every way a probe
 * fails looks the same here, a signed-out login included, so past this the failure shows instead of old
 * numbers. It counts from the first failure, not from the good read, so one blip after an idle stretch
 * or a restart keeps the old numbers.
 */
export const USAGE_HELD_MS = 5 * 60_000;

type Reading<T> = { value: T; refreshing: boolean };

type Entry<T> = {
  pending?: Promise<Reading<T>>;
  value?: T;
  settledAt?: number;
  lifetime?: number;
  /** Preserve the most recent failure so the hold can expire inside the retry window. */
  held?: { since: number; failure: T };
};

/**
 * Remembers loads by key. A load still running is always shared, however long it takes; a settled answer
 * is fresh for its own lifetime, counted from when it settled. A failed load is forgotten. A load that
 * settles on an answer `failed` rejects keeps the older good answer for the failed answer's lifetime,
 * reported as `refreshing` until a later load replaces it or loads have failed for USAGE_HELD_MS.
 *
 * `seed` supplies an answer kept elsewhere, such as the database, for a key this has not loaded since it
 * started, and `settled` hears each answer a load settles on, to keep it there.
 */
class Kept<T> {
  private entries = new Map<string, Entry<T>>();
  constructor(
    private now: () => number,
    private keep: {
      seed?: (key: string) => { value: T; settledAt: number } | undefined;
      settled?: (key: string, value: T, settledAt: number) => void;
      failed?: (value: T) => boolean;
    } = {},
  ) {}
  /**
   * The answer for `key`: the kept one while it is younger than `maxAge` and its lifetime, else a new
   * load's. An older answer that `stale` accepts comes back at once marked `refreshing` while one shared
   * load replaces it in the background; any other waits for the load.
   */
  async read(
    key: string,
    maxAge: number,
    load: () => Promise<T>,
    lifetime: (value: T) => number = () => USAGE_KEPT_MS,
    stale: (value: T) => boolean = () => false,
  ): Promise<Reading<T>> {
    let entry = this.entries.get(key);
    if (!entry && this.keep.seed) {
      const seeded = this.keep.seed(key);
      if (seeded) {
        entry = { ...seeded, lifetime: lifetime(seeded.value) };
        this.entries.set(key, entry);
      }
    }
    const now = this.now();
    const held = entry?.held;
    const expired = held && now - held.since >= USAGE_HELD_MS;
    if (
      entry?.settledAt !== undefined &&
      now - entry.settledAt < Math.min(maxAge, entry.lifetime!)
    ) {
      if (expired) return { value: held.failure, refreshing: false };
      return { value: entry.value!, refreshing: Boolean(entry.held) };
    }
    const pending = entry?.pending ?? this.start(key, entry, load, lifetime);
    if (!expired && entry?.value !== undefined && stale(entry.value))
      return { value: entry.value, refreshing: true };
    return pending;
  }
  private start(
    key: string,
    entry: Entry<T> | undefined,
    load: () => Promise<T>,
    lifetime: (value: T) => number,
  ) {
    const pending: Promise<Reading<T>> = load().then((value) => {
      const current = this.entries.get(key);
      if (current?.pending !== pending) return { value, refreshing: false };
      const settledAt = this.now();
      const { failed } = this.keep;
      const kept = current.value;
      const heldSince = current.held?.since ?? settledAt;
      if (
        failed?.(value) &&
        kept !== undefined &&
        !failed(kept) &&
        settledAt - heldSince < USAGE_HELD_MS
      ) {
        // A failed read does not replace a recent good one; retry once the failed read's lifetime passes.
        this.entries.set(key, {
          value: kept,
          settledAt,
          lifetime: lifetime(value),
          held: { since: heldSince, failure: value },
        });
        return { value: kept, refreshing: true };
      }
      this.entries.set(key, { value, settledAt, lifetime: lifetime(value) });
      this.keep.settled?.(key, value, settledAt);
      return { value, refreshing: false };
    });
    // Background readers can return the stale answer without awaiting this load.
    void pending.catch(() => {
      if (this.entries.get(key)?.pending === pending) this.entries.delete(key);
    });
    // The older answer stays, for stale reads while this runs.
    this.entries.set(key, {
      pending,
      value: entry?.value,
      ...(entry?.held ? { held: entry.held } : {}),
    });
    return pending;
  }
  prune() {
    for (const [key, entry] of this.entries)
      if (!entry.pending && this.now() - entry.settledAt! >= USAGE_FORGET_MS)
        this.entries.delete(key);
  }
}

/**
 * Plan limits and turn counts for the provider accounts behind the assistants a person can see.
 */
export async function installAccountUsageRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  store: Store,
  nowOrOptions:
    | (() => number)
    | {
        now?: () => number;
        providerAccounts?: ProviderAccountsService;
        /** Lets administrators see the shared assistants' sign-in. */
        canManageHousehold?: (req: FastifyRequest) => boolean;
        probeNativeUsage?: (
          target: ProviderUsageAccountTarget,
        ) => Promise<ProviderUsageProbeResult>;
      } = () => Date.now(),
) {
  const now =
    typeof nowOrOptions === "function" ? nowOrOptions : (nowOrOptions.now ?? (() => Date.now()));
  const providerAccounts =
    typeof nowOrOptions === "function" ? undefined : nowOrOptions.providerAccounts;
  const canManageHousehold =
    typeof nowOrOptions === "function" ? undefined : nowOrOptions.canManageHousehold;
  const probeNative =
    typeof nowOrOptions === "function"
      ? probeNativeAccountUsage
      : (nowOrOptions.probeNativeUsage ?? probeNativeAccountUsage);
  // The last good read of each account outlives a restart, so Usage opens on it at once while the
  // provider is asked again. A failed read is never kept there: it would replace a good one.
  const snapshots = new Kept<AccountSnapshot>(now, {
    seed: (key) => {
      const kept = store.usage.accountSnapshot(key);
      return kept && { value: kept.snapshot, settledAt: kept.settledAt };
    },
    failed: (value) => value.transient === true,
    settled: (key, value, settledAt) => {
      if (value.transient) return;
      // A background refresh has no request to fail; a full disk only costs the next restart its head start.
      try {
        store.usage.saveAccountSnapshot(key, value, settledAt);
      } catch (error) {
        app.log.warn({ err: error }, "Could not keep the account usage read");
      }
    },
  });

  apiRoute(app, "GET /usage/accounts", {}, async (req) => {
    const { refresh } = z
      .object({ refresh: z.literal("1").optional() })
      .strict()
      .parse(req.query);
    const maxAge = refresh ? USAGE_REFRESH_MS : USAGE_KEPT_MS;
    snapshots.prune();
    if (!providerAccounts) return { accounts: [], unavailableBots: [] };
    // Whether any account answered from an older read while a new one runs.
    let refreshing = false;

    const userId = signedIn(req).id;
    const bots = await visibleBots(runtime, store, userId);
    const visibleIds = new Set(bots.map((bot) => bot.id));
    const actor = { userId, canManageHousehold: canManageHousehold?.(req) ?? false };
    const overview = await providerAccounts.listOverview(actor, { autoCheck: false });
    const nowIso = new Date(now()).toISOString();
    const cutoff7d = now() - 7 * 86_400_000;
    const cutoff30d = now() - 30 * 86_400_000;
    const managedBots = store.managedBots.listManagedBots();
    const used = (row: UsageAccount) => tightestWindow(row)?.usedPercent ?? -1;
    const accounts: UsageAccount[] = await mapLimit(overview.accounts, 4, async (acc) => {
      const assignedBotIds = managedBots
        .filter(
          (bot) =>
            bot.archivedAt == null &&
            visibleIds.has(bot.id) &&
            (bot.credentialId === acc.id ||
              (!bot.credentialId && acc.harnesses.includes(bot.harness))),
        )
        .map((bot) => bot.id);
      const turns7d = store.transcripts.countAssistantTurns(assignedBotIds, cutoff7d);
      const turns30d = store.transcripts.countAssistantTurns(assignedBotIds, cutoff30d);
      const sourceLabel =
        acc.source === "cli_login"
          ? "CLI sign-in"
          : acc.source === "stored_key"
            ? "API key"
            : "Host environment";
      const key = createHash("sha256").update(`native:${acc.id}`).digest("hex").slice(0, 32);
      const provider = harnessProvider(acc.harnesses[0] ?? acc.vendor, acc.vendor);
      const target =
        acc.state === "connected" ? providerAccounts.resolveUsageTarget(actor, acc.id) : undefined;
      const read = target
        ? await snapshots.read(
            `native:${acc.id}`,
            maxAge,
            async (): Promise<AccountSnapshot> => {
              const probed = await probeNative(target).catch((): ProviderUsageProbeResult => ({
                windows: [],
                transient: true,
              }));
              return {
                key,
                provider,
                plan: probed.plan ?? null,
                title: acc.label,
                fetchedAt: new Date(now()).toISOString(),
                windows: probed.windows,
                details: probed.details ?? [],
                unavailableReason: probed.unavailableReason ?? null,
                bankedResets: probed.bankedResets ?? 0,
                identity: null,
                transient: probed.transient,
              };
            },
            (value) => (value.transient ? USAGE_REFRESH_MS : USAGE_KEPT_MS),
            // Refresh is a person asking for the provider's word now, so it waits for it, and a failed
            // read is no answer worth showing while the next one runs.
            (value) => !refresh && !value.transient,
          )
        : undefined;
      if (read?.refreshing) refreshing = true;
      const liveSnapshot = read?.value;
      const details = [
        `${sourceLabel} · ${acc.scope === "household" ? "Household" : "Personal"}`,
        `${turns7d} turn${turns7d === 1 ? "" : "s"} in 7 days · ${turns30d} in 30 days`,
        ...(liveSnapshot?.details ?? []),
        ...(acc.detail ? [acc.detail] : []),
      ];
      return {
        key,
        provider,
        plan: liveSnapshot?.plan ?? acc.label,
        title: acc.label,
        fetchedAt: liveSnapshot?.fetchedAt ?? acc.checkedAt ?? nowIso,
        windows: liveSnapshot?.windows ?? [],
        details,
        unavailableReason:
          acc.state !== "connected"
            ? acc.detail || `Account status: ${acc.state.replace(/_/g, " ")}.`
            : (liveSnapshot?.unavailableReason ?? null),
        bankedResets: liveSnapshot?.bankedResets ?? 0,
        botIds: assignedBotIds,
        fallbackOnly: false,
      };
    });
    accounts.sort((a, b) => used(b) - used(a) || a.provider.localeCompare(b.provider));
    return { accounts, unavailableBots: [], ...(refreshing ? { refreshing: true } : {}) };
  });
}
