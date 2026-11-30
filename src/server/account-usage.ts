import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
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
import { tightestWindow } from "../shared/account-usage.js";

/** Limits move in minutes, and every read asks the provider, so one answer serves everyone for a minute. */
export const USAGE_KEPT_MS = 60_000;
/** Refresh may ask again sooner, but not more often than this, however many people press it. A failed read is kept this long. */
export const USAGE_REFRESH_MS = 15_000;
/** Answers nobody has asked for in this long are dropped, so removed assistants and replaced credentials do not pile up. */
export const USAGE_FORGET_MS = 10 * 60_000;

/**
 * Remembers loads by key. A load still running is always shared, however long it takes; a settled answer
 * is fresh for its own lifetime, counted from when it settled. A failed load is forgotten.
 */
class Kept<T> {
  private entries = new Map<
    string,
    { pending?: Promise<T>; value?: T; settledAt?: number; lifetime?: number }
  >();
  constructor(private now: () => number) {}
  get(
    key: string,
    maxAge: number,
    load: () => Promise<T>,
    lifetime: (value: T) => number = () => USAGE_KEPT_MS,
  ): Promise<T> {
    const entry = this.entries.get(key);
    if (entry?.pending) return entry.pending;
    if (
      entry?.settledAt !== undefined &&
      this.now() - entry.settledAt < Math.min(maxAge, entry.lifetime!)
    )
      return Promise.resolve(entry.value!);
    const pending = load();
    this.entries.set(key, { pending, value: entry?.value });
    pending.then(
      (value) => {
        if (this.entries.get(key)?.pending === pending)
          this.entries.set(key, { value, settledAt: this.now(), lifetime: lifetime(value) });
      },
      () => {
        if (this.entries.get(key)?.pending === pending) this.entries.delete(key);
      },
    );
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
        probeNativeUsage?: (
          target: ProviderUsageAccountTarget,
        ) => Promise<ProviderUsageProbeResult>;
      } = () => Date.now(),
) {
  const now =
    typeof nowOrOptions === "function" ? nowOrOptions : (nowOrOptions.now ?? (() => Date.now()));
  const providerAccounts =
    typeof nowOrOptions === "function" ? undefined : nowOrOptions.providerAccounts;
  const probeNative =
    typeof nowOrOptions === "function"
      ? probeNativeAccountUsage
      : (nowOrOptions.probeNativeUsage ?? probeNativeAccountUsage);
  const snapshots = new Kept<AccountSnapshot>(now);

  apiRoute(app, "GET /usage/accounts", {}, async (req) => {
    const { refresh } = z
      .object({ refresh: z.literal("1").optional() })
      .strict()
      .parse(req.query);
    const maxAge = refresh ? USAGE_REFRESH_MS : USAGE_KEPT_MS;
    snapshots.prune();
    if (!providerAccounts) return { accounts: [], unavailableBots: [] };

    const userId = signedIn(req).id;
    const bots = await visibleBots(runtime, store, userId);
    const visibleIds = new Set(bots.map((bot) => bot.id));
    const actor = { userId, canManageHousehold: false };
    const overview = await providerAccounts.listOverview(actor, { autoCheck: false });
    const nowIso = new Date(now()).toISOString();
    const cutoff7d = now() - 7 * 86_400_000;
    const cutoff30d = now() - 30 * 86_400_000;
    const countTurns = (botIds: string[], since: number) => {
      if (!botIds.length) return 0;
      const placeholders = botIds.map(() => "?").join(",");
      const row = store.db
        .prepare(
          `SELECT count(DISTINCT COALESCE(run_id, message_id)) AS turns
           FROM transcript_messages
           WHERE bot_id IN (${placeholders}) AND role='assistant' AND updated_at>=?`,
        )
        .get(...botIds, since) as { turns: number };
      return row.turns;
    };
    const harnessProvider = (harness: string, vendor: string) =>
      harness === "codex"
        ? "openai-codex"
        : harness === "claude-code"
          ? "anthropic"
          : harness === "grok"
            ? "xai"
            : harness === "antigravity"
              ? "antigravity"
              : vendor === "openrouter"
                ? "openrouter"
                : harness;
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
      const turns7d = countTurns(assignedBotIds, cutoff7d);
      const turns30d = countTurns(assignedBotIds, cutoff30d);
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
      const liveSnapshot = target
        ? await snapshots.get(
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
          )
        : undefined;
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
    return { accounts, unavailableBots: [] };
  });
}
