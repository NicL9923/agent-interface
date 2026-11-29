import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { visibleBots } from "./bot-access.js";
import { mapLimit } from "./concurrency.js";
import { httpError } from "./http-error.js";
import type { ProviderAccountsService } from "./provider-accounts.js";
import {
  probeNativeAccountUsage,
  type ProviderUsageAccountTarget,
  type ProviderUsageProbeResult,
} from "./provider-usage.js";
import type { Store } from "./store.js";
import type { Runtime } from "../shared/types.js";
import type { ExperienceResult } from "../shared/experience.js";
import type { AccountSnapshot, UsageAccount } from "../shared/account-usage.js";
import { tightestWindow } from "../shared/account-usage.js";

/** Limits move in minutes, and every read asks the provider, so one answer serves everyone for a minute. */
export const USAGE_KEPT_MS = 60_000;
/** Refresh may ask again sooner, but not more often than this, however many people press it. A failed read is kept this long. */
export const USAGE_REFRESH_MS = 15_000;
/** Answers nobody has asked for in this long are dropped, so removed assistants and replaced credentials do not pile up. */
export const USAGE_FORGET_MS = 10 * 60_000;
const CHATGPT = "openai-codex";
const accountKey = z.string().regex(/^[0-9a-f]{32}$/);
type Listed = ExperienceResult<"accounts">["accounts"][number];
type Group = { key: string; provider: string; profile: string; botIds: string[]; main: boolean };

/**
 * Remembers loads by key. A load still running is always shared, however long it takes; a settled answer
 * is fresh for its own lifetime, counted from when it settled. A failed load is forgotten, and one that
 * settles after its key was forgotten, as a reset forgets it, is not kept.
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
    // The last answer stays readable through peek while the next one loads, so a reset still knows whose read it is.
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
  peek(key: string) {
    return this.entries.get(key)?.value;
  }
  loading(key: string) {
    return !!this.entries.get(key)?.pending;
  }
  forget(key: string) {
    this.entries.delete(key);
  }
  keys() {
    return [...this.entries.keys()];
  }
  prune() {
    for (const [key, entry] of this.entries)
      if (!entry.pending && this.now() - entry.settledAt! >= USAGE_FORGET_MS)
        this.entries.delete(key);
  }
}

/**
 * Plan limits and credits for the accounts behind the assistants a person can see.
 *
 * Each profile lists its accounts without the network; profiles that share a credential share an account
 * key, so each account is read from its provider once, through the first visible profile that uses it.
 * Another person's personal assistant is never asked, so it never appears among an account's users.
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
  const lists = new Kept<Listed[]>(now);
  const snapshots = new Kept<AccountSnapshot>(now);
  // Keyed by the account, so a reset through one sign-in also waits for one through another.
  const redeeming = new Set<string>();
  // Each account key's provider, as last listed, so a reset knows which reads could be the same account.
  const providers = new Map<string, string>();
  function experience() {
    if (!runtime.experienceRequest)
      throw httpError(409, "Account usage is unavailable on this runtime.");
    return runtime.experienceRequest.bind(runtime);
  }
  async function groups(userId: string, maxAge: number) {
    const ask = experience();
    const bots = await visibleBots(runtime, store, userId);
    const failures: unknown[] = [];
    const listed = await mapLimit(bots, 4, async (bot) => {
      try {
        return {
          bot,
          rows: await lists.get(
            bot.id,
            maxAge,
            async () => (await ask({ operation: "accounts", profile: bot.id })).accounts,
          ),
        };
      } catch (error) {
        failures.push(error);
        return { bot, rows: [] as Listed[], failed: true };
      }
    });
    // An add-on from before account usage refuses the operation for every assistant alike.
    if (
      bots.length &&
      failures.length === bots.length &&
      failures.every(
        (error) => error instanceof Error && error.message === "Unknown experience operation.",
      )
    )
      throw httpError(
        409,
        "Account usage needs a newer WildBots add-on in Hermes. Activate the current release.",
      );
    const found = new Map<string, Group>();
    for (const { bot, rows } of listed)
      for (const row of rows) {
        const group = found.get(row.key) ?? {
          key: row.key,
          provider: row.provider,
          profile: bot.id,
          botIds: [],
          main: false,
        };
        if (!group.botIds.includes(bot.id)) group.botIds.push(bot.id);
        group.main ||= row.role === "main";
        found.set(row.key, group);
        providers.set(row.key, row.provider);
      }
    return {
      groups: [...found.values()],
      unavailableBots: listed.filter((row) => "failed" in row).map((row) => row.bot.id),
    };
  }
  async function snapshot(group: Group, maxAge: number): Promise<AccountSnapshot> {
    try {
      return await snapshots.get(
        group.key,
        maxAge,
        () => experience()({ operation: "account_usage", profile: group.profile, key: group.key }),
        (value) => (value.transient ? USAGE_REFRESH_MS : USAGE_KEPT_MS),
      );
    } catch {
      return {
        key: group.key,
        provider: group.provider,
        plan: null,
        title: "Account limits",
        fetchedAt: new Date(now()).toISOString(),
        windows: [],
        details: [],
        unavailableReason: "WildBots could not read this account's limits right now.",
        bankedResets: 0,
        identity: null,
      };
    }
  }
  const account = (
    { identity: _identity, transient: _transient, ...snapshot }: AccountSnapshot,
    group: Group,
  ): UsageAccount => ({ ...snapshot, botIds: group.botIds, fallbackOnly: !group.main });
  /**
   * Every key that may hold this account's limits from before a reset: `key`, keys last read as the same account,
   * and ChatGPT reads still loading whose account was never identified. Forgetting one only costs a fresh read.
   */
  const aliases = (key: string) => {
    const identity = snapshots.peek(key)?.identity;
    return snapshots
      .keys()
      .filter(
        (other) =>
          other === key ||
          (!!identity && snapshots.peek(other)?.identity === identity) ||
          (snapshots.loading(other) &&
            providers.get(other) === CHATGPT &&
            !snapshots.peek(other)?.identity),
      );
  };

  apiRoute(app, "GET /usage/accounts", {}, async (req) => {
    const { refresh } = z
      .object({ refresh: z.literal("1").optional() })
      .strict()
      .parse(req.query);
    const maxAge = refresh ? USAGE_REFRESH_MS : USAGE_KEPT_MS;
    lists.prune();
    snapshots.prune();
    const { groups: found, unavailableBots } = await groups(signedIn(req).id, maxAge);
    const read = await mapLimit(found, 4, async (group) => ({
      group,
      snapshot: await snapshot(group, maxAge),
    }));
    // Two credentials Hermes identifies as one account, such as two ChatGPT sign-ins, show once.
    const merged = new Map<string, { group: Group; snapshot: AccountSnapshot }>();
    for (const entry of read) {
      const same = entry.snapshot.identity ? merged.get(entry.snapshot.identity) : undefined;
      if (!same) {
        merged.set(entry.snapshot.identity ?? `key:${entry.group.key}`, {
          ...entry,
          group: { ...entry.group },
        });
        continue;
      }
      for (const botId of entry.group.botIds)
        if (!same.group.botIds.includes(botId)) same.group.botIds.push(botId);
      same.group.main ||= entry.group.main;
    }
    const used = (row: UsageAccount) => tightestWindow(row)?.usedPercent ?? -1;
    const accounts = [...merged.values()]
      .map((entry) => account(entry.snapshot, entry.group))
      .sort(
        (a, b) =>
          Number(a.fallbackOnly) - Number(b.fallbackOnly) ||
          used(b) - used(a) ||
          a.provider.localeCompare(b.provider),
      );
    if (!accounts.length && providerAccounts) {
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
      const nativeAccounts: UsageAccount[] = await mapLimit(overview.accounts, 4, async (acc) => {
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
          acc.state === "connected"
            ? providerAccounts.resolveUsageTarget(actor, acc.id)
            : undefined;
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
      nativeAccounts.sort((a, b) => used(b) - used(a) || a.provider.localeCompare(b.provider));
      return { accounts: nativeAccounts, unavailableBots };
    }
    return { accounts, unavailableBots };
  });

  apiRoute(
    app,
    "POST /usage/accounts/:key/reset",
    {
      body: z
        .object({ confirmed: z.literal(true), requestId: z.string().uuid(), force: z.boolean() })
        .strict(),
    },
    async (req, { requestId, force }) => {
      const { key } = z.object({ key: accountKey }).parse(req.params);
      const { groups: found } = await groups(signedIn(req).id, USAGE_KEPT_MS);
      const group = found.find((row) => row.key === key);
      if (!group) throw httpError(404, "None of your assistants uses that account.");
      if (group.provider !== CHATGPT)
        throw httpError(409, "Only ChatGPT accounts have banked resets.");
      // A second press while the first is still out would ask for a second spend. Hermes refuses it too.
      const owner = snapshots.peek(key)?.identity ?? key;
      if (redeeming.has(owner))
        throw httpError(409, "A reset for this account is already in progress.");
      redeeming.add(owner);
      const stale = aliases(key);
      let outcome: ExperienceResult<"account_reset">;
      try {
        outcome = await experience()({
          operation: "account_reset",
          profile: group.profile,
          key,
          requestId,
          force,
        });
      } finally {
        redeeming.delete(owner);
        for (const alias of stale) snapshots.forget(alias);
      }
      const fresh = await snapshot(group, USAGE_KEPT_MS);
      return {
        ...outcome,
        ...(fresh.unavailableReason && !fresh.windows.length
          ? {}
          : { account: account(fresh, group) }),
      };
    },
  );
}
