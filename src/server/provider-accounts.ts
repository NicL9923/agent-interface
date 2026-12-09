import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import {
  credentialSourceOf,
  MAX_ACCOUNT_LABEL,
  type CredentialRecord,
  type CredentialSource,
  type NativeHarnessKind,
} from "../shared/harness.js";
import type {
  CreateProviderAccountInput,
  ProviderAccount,
  ProviderAccountsOverview,
  ProviderLoginFlow,
  ProviderMethodInfo,
  ProviderUpdateResult,
  UpdateProviderAccountInput,
} from "../shared/provider-accounts.js";
import type { ProviderUsageAccountTarget } from "./provider-usage.js";
import type { ProviderUpdater } from "./provider-updates.js";
import {
  accountAuthRoot,
  BILLING_FLIP_ENVIRONMENT,
  resolveCredentialEnv,
  usesIsolatedHome,
} from "./credential-env.js";
import {
  HARNESS_DRIVER_IDS,
  normalizeHarnessId,
  type HarnessAuthContext,
  type HarnessAuthStatus,
  type HarnessDriver,
  type HarnessDriverId,
  type HarnessProbeResult,
} from "./harness/driver.js";
import { reservedHarnessEnvironment } from "./harness/process-spawn.js";
import { httpError } from "./http-error.js";
import { keyHintOf, providerKeyScope, providerKeySecretName } from "./provider-keys.js";
import {
  API_KEY_MAX_LENGTH,
  API_KEY_MIN_LENGTH,
  ENV_VAR_NAME_PATTERN,
  inferVendorFromEnvVar,
  PROVIDER_METHODS,
} from "./provider-methods.js";
import type { Store } from "./store.js";

/** The person acting, and whether they may manage household accounts. */
export interface ProviderAccountActor {
  userId: string;
  canManageHousehold: boolean;
}

export interface ProviderAccountsOptions {
  store: Store;
  drivers: Partial<Record<HarnessDriverId, HarnessDriver>>;
  /** The native harness workspace root; isolated logins live in `<workspaceRoot>/auth/<id>`. */
  workspaceRoot: string;
  now?: () => number;
  /** How long a sign-in flow stays pending before it expires. Default 15 minutes. */
  flowTtlMs?: number;
  /** How long CLI probes and host-login checks answer the overview. Default 60 seconds. */
  probeTtlMs?: number;
  /** Bound on each probe or host-login check in the overview. Default 4 seconds. */
  probeTimeoutMs?: number;
  /** Optional CLI version checker and updater (enabled in the live server). */
  updater?: ProviderUpdater;
  /** Called after an account's auth changes, so cached catalogs and warm sessions refresh. */
  onChanged?: (credential: CredentialRecord) => void;
}

type FlowRecord = {
  flow: ProviderLoginFlow;
  starterId: string;
  harness: NativeHarnessKind;
  expiresAt: number;
  cancel?: () => Promise<void>;
  /** When a host-command flow last asked the CLI whether sign-in finished. */
  checkedAt?: number;
};

const DEFAULT_FLOW_TTL_MS = 15 * 60_000;
const DEFAULT_PROBE_TTL_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
/** A host-command flow polls the CLI at most this often while someone watches it. */
const HOST_COMMAND_POLL_MS = 3_000;
/** A settled flow stays readable this long, so the person who started it sees how it ended. */
const SETTLED_FLOW_KEEP_MS = 5 * 60_000;
const keyEnvName = /_API_KEY$|_TOKEN$/;
const SOURCE_LABELS: Record<CredentialSource, string> = {
  cli_login: "sign-in",
  stored_key: "API key",
  host_env: "server key",
};
const missingAccount = () => new NotFound("Provider account not found.");
const missingFlow = () => new NotFound("Sign-in not found.");
const forbidden = (message: string) => httpError(403, message);

function withDeadline<T>(work: Promise<T>, ms: number, timeout: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<T>((done) => {
      timer = setTimeout(() => done(timeout()), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

export type ProviderAccountsService = ReturnType<typeof createProviderAccounts>;

/**
 * Model provider accounts over the bot credential registry: CLI sign-ins (isolated per account or
 * the host's own login), write-only API keys in the encrypted vault, and admin-only host keys.
 * Personal accounts are visible only to their owner; household accounts to everyone, managed by
 * integration admins.
 */
export function createProviderAccounts({
  store,
  drivers,
  workspaceRoot,
  now = Date.now,
  flowTtlMs = DEFAULT_FLOW_TTL_MS,
  probeTtlMs = DEFAULT_PROBE_TTL_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  updater,
  onChanged,
}: ProviderAccountsOptions) {
  const authRoot = join(resolve(workspaceRoot), "auth");
  const flows = new Map<string, FlowRecord>();
  const starting = new Set<string>();
  const probes = new Map<string, { at: number; value: Promise<HarnessProbeResult> }>();
  const hostLogins = new Map<string, { at: number; value: Promise<HarnessAuthStatus> }>();
  const accountChecks = new Map<string, { at: number; value: Promise<HarnessAuthStatus> }>();
  const registered = HARNESS_DRIVER_IDS.flatMap((id) => (drivers[id] ? [drivers[id]] : []));

  const harnessOf = (credential: CredentialRecord): NativeHarnessKind =>
    credential.allowedHarnesses[0];
  const driverOf = (credential: CredentialRecord) => drivers[harnessOf(credential)];
  const visible = (credential: CredentialRecord, actor: ProviderAccountActor) =>
    credential.ownerId === undefined || credential.ownerId === actor.userId;
  const manageable = (credential: CredentialRecord, actor: ProviderAccountActor) =>
    credential.ownerId === undefined
      ? actor.canManageHousehold
      : credential.ownerId === actor.userId;

  /** The account, if this person may see it. Someone else's personal account reads as missing. */
  function visibleAccount(id: string, actor: ProviderAccountActor): CredentialRecord {
    const credential = store.managedBots.getCredential(id);
    if (!credential || !visible(credential, actor)) throw missingAccount();
    return credential;
  }

  function managedAccount(id: string, actor: ProviderAccountActor): CredentialRecord {
    const credential = visibleAccount(id, actor);
    if (!manageable(credential, actor))
      throw forbidden("Only a household admin can change a household account.");
    return credential;
  }

  function toAccount(credential: CredentialRecord, actor: ProviderAccountActor): ProviderAccount {
    const source = credentialSourceOf(credential);
    return {
      id: credential.id,
      label: credential.label,
      vendor: credential.vendor,
      harnesses: [...credential.allowedHarnesses],
      source,
      ...(source === "cli_login" ? { useHostHome: credential.useHostHome !== false } : {}),
      scope: credential.ownerId === undefined ? "household" : "personal",
      mine: credential.ownerId === actor.userId,
      // A credential from before health checks has been serving assistants; it reads as connected.
      state: credential.lastState ?? "connected",
      ...(credential.lastDetail ? { detail: credential.lastDetail } : {}),
      ...(credential.accountLabel ? { accountLabel: credential.accountLabel } : {}),
      ...(credential.keyHint ? { keyHint: credential.keyHint } : {}),
      ...(credential.envVar ? { envVar: credential.envVar } : {}),
      ...(credential.checkedAt !== undefined
        ? { checkedAt: new Date(credential.checkedAt).toISOString() }
        : {}),
      usedBy: store.managedBots.botsUsingCredential(credential.id).length,
      canManage: manageable(credential, actor),
    };
  }

  function authContext(credential: CredentialRecord): HarnessAuthContext {
    const { env, unset } = resolveCredentialEnv(credential, harnessOf(credential), {
      authRoot,
      secrets: store.secrets,
    });
    return { cacheKey: credential.id, env, unsetEnv: unset };
  }

  function changed(credential: CredentialRecord) {
    for (const harness of credential.allowedHarnesses)
      drivers[harness]?.invalidateModels?.(credential.id);
    onChanged?.(credential);
  }

  function record(credential: CredentialRecord, status: HarnessAuthStatus): CredentialRecord {
    const updated =
      store.managedBots.recordCredentialHealth(
        credential.id,
        {
          lastState: status.state,
          lastDetail: status.detail,
          accountLabel: status.accountLabel,
        },
        now(),
      ) ?? credential;
    if (credential.lastState !== status.state) changed(updated);
    return updated;
  }

  /** Asks the vendor whether this account works now, without changing it. */
  async function check(credential: CredentialRecord): Promise<HarnessAuthStatus> {
    const driver = driverOf(credential);
    if (!driver) return { state: "unavailable", detail: "This harness is not installed." };
    let ctx: HarnessAuthContext;
    try {
      ctx = authContext(credential);
    } catch (error) {
      return {
        state: credentialSourceOf(credential) === "host_env" ? "unavailable" : "invalid",
        detail: errorMessage(error, "This account's key is unavailable."),
      };
    }
    try {
      const key = ctx.env && Object.values(ctx.env)[0];
      if (credentialSourceOf(credential) !== "cli_login" && key && driver.auth?.validateKey) {
        const probeVendor =
          driver.id === "pi" && credentialSourceOf(credential) === "host_env" && credential.envVar
            ? inferVendorFromEnvVar(credential.envVar)
            : credential.vendor;
        if (probeVendor === "custom") return { state: "connected" };
        return await driver.auth.validateKey(key, undefined, probeVendor);
      }
      if (driver.auth?.status) return await driver.auth.status(ctx);
      const [catalog] = await driver.listModels(ctx);
      return catalog?.authenticated
        ? { state: "connected" }
        : { state: "signed_out", detail: catalog?.warning };
    } catch (error) {
      return {
        state: "unavailable",
        detail: errorMessage(error, "The check did not finish."),
      };
    }
  }

  function cached<T>(
    map: Map<string, { at: number; value: Promise<T> }>,
    key: string,
    load: () => Promise<T>,
  ): Promise<T> {
    const hit = map.get(key);
    if (hit && now() - hit.at < probeTtlMs) return hit.value;
    const value = load();
    map.set(key, { at: now(), value });
    void value.catch(() => {
      if (map.get(key)?.value === value) map.delete(key);
    });
    return value;
  }

  async function methodFor(
    driver: HarnessDriver,
    includeHostLogin: boolean,
    refresh = false,
  ): Promise<ProviderMethodInfo> {
    const harness: NativeHarnessKind = driver.id;
    const method = PROVIDER_METHODS[harness];
    if (refresh) {
      probes.delete(harness);
      hostLogins.delete(harness);
    }
    const probed = await withDeadline(
      cached(probes, harness, () => driver.probe()).catch((): HarnessProbeResult => ({
        available: false,
        reason: "The harness probe failed.",
      })),
      probeTimeoutMs,
      (): HarnessProbeResult => ({
        available: false,
        reason: `${driver.displayName} is slow to answer.`,
      }),
    );
    // The host's own CLI login is only surfaced to household admins, checked with host API keys stripped.
    const [hostStatus, update] = await Promise.all([
      includeHostLogin &&
      probed.available &&
      method.sources.includes("cli_login") &&
      driver.auth?.status
        ? withDeadline(
            cached(hostLogins, harness, () =>
              driver.auth!.status!({
                unsetEnv: [...(BILLING_FLIP_ENVIRONMENT[harness] ?? [])],
              }),
            ).catch((): HarnessAuthStatus => ({ state: "unavailable" })),
            probeTimeoutMs,
            (): HarnessAuthStatus => ({ state: "unavailable" }),
          )
        : Promise.resolve(undefined),
      updater
        ? withDeadline(
            updater.inspect(harness, probed.version, { refresh }).catch(() => undefined),
            probeTimeoutMs,
            () => undefined,
          )
        : Promise.resolve(undefined),
    ]);
    return {
      harness,
      displayName: driver.displayName,
      vendor: method.vendor,
      cliAvailable: probed.available,
      ...(probed.version ? { cliVersion: probed.version } : {}),
      ...(probed.reason ? { cliReason: probed.reason } : {}),
      sources: [...method.sources],
      defaultEnvVar: method.envVar,
      ...(hostStatus
        ? {
            hostLoginDetected: hostStatus.state === "connected",
            ...(hostStatus.state === "connected" && hostStatus.accountLabel
              ? { hostLoginLabel: hostStatus.accountLabel }
              : {}),
          }
        : {}),
      ...(update ? { update } : {}),
    };
  }

  function validEnvVar(harness: NativeHarnessKind, value: string | undefined): string {
    const name = value?.trim();
    const method = PROVIDER_METHODS[harness];
    if (
      !name ||
      !ENV_VAR_NAME_PATTERN.test(name) ||
      reservedHarnessEnvironment(name) ||
      !keyEnvName.test(name) ||
      !method.hostEnvPattern.test(name)
    )
      throw new InvalidInput(
        `Enter a valid ${method.vendor} API-key environment variable name (for example ${method.envVar}).`,
      );
    return name;
  }

  function validApiKey(value: string | undefined): string {
    const key = value?.trim();
    if (
      !key ||
      key.length < API_KEY_MIN_LENGTH ||
      key.length > API_KEY_MAX_LENGTH ||
      /\s/.test(key)
    )
      throw new InvalidInput("Paste the whole API key.");
    return key;
  }

  /** Refuses a key the vendor rejects. A vendor that cannot be reached leaves the key unchecked. */
  async function vetKey(
    driver: HarnessDriver,
    key: string,
    vendor: CredentialRecord["vendor"],
  ): Promise<HarnessAuthStatus> {
    if (!driver.auth?.validateKey) return { state: "connected" };
    const status = await driver.auth.validateKey(key, undefined, vendor);
    if (status.state === "invalid")
      throw new InvalidInput(status.detail ?? "The provider rejected this API key.");
    return status;
  }

  // --- Sign-in flows ---------------------------------------------------------------------------

  function settle(entry: FlowRecord, status: ProviderLoginFlow["status"], message: string) {
    if (entry.flow.status !== "pending") return;
    entry.flow = { ...entry.flow, status, message };
    // Settled flows linger briefly for the starter, then go.
    entry.expiresAt = now() + SETTLED_FLOW_KEEP_MS;
    entry.cancel = undefined;
  }

  function sweep() {
    for (const [flowId, entry] of flows) {
      if (now() < entry.expiresAt) continue;
      if (entry.flow.status === "pending") {
        void entry.cancel?.().catch(() => undefined);
        settle(entry, "expired", "This sign-in expired. Start it again.");
        continue;
      }
      flows.delete(flowId);
    }
  }

  function pendingFor(accountId: string) {
    for (const entry of flows.values())
      if (entry.flow.accountId === accountId && entry.flow.status === "pending") return entry;
    return undefined;
  }

  function starterFlow(flowId: string, actor: ProviderAccountActor): FlowRecord {
    sweep();
    const entry = flows.get(flowId);
    // Only the person who started a sign-in can watch or cancel it; anyone else sees nothing.
    if (!entry || entry.starterId !== actor.userId) throw missingFlow();
    return entry;
  }

  async function startFlow(
    credential: CredentialRecord,
    actor: ProviderAccountActor,
  ): Promise<ProviderLoginFlow> {
    sweep();
    const existing = pendingFor(credential.id);
    if (existing) {
      if (existing.starterId === actor.userId) return existing.flow;
      throw new Conflict("Someone is already signing in to this account. Try again shortly.");
    }
    // The vendor call below is slow; a second request meanwhile must not start a second login.
    if (starting.has(credential.id))
      throw new Conflict("This sign-in is already starting. Try again in a moment.");
    starting.add(credential.id);
    try {
      return await beginFlow(credential, actor);
    } finally {
      starting.delete(credential.id);
    }
  }

  async function beginFlow(
    credential: CredentialRecord,
    actor: ProviderAccountActor,
  ): Promise<ProviderLoginFlow> {
    const harness = harnessOf(credential);
    const driver = drivers[harness];
    if (!driver) throw new Conflict("This harness is not installed on the server.");
    const flowId = randomBytes(32).toString("base64url");
    const ttlEnd = now() + flowTtlMs;
    const base = { flowId, accountId: credential.id };
    const entry: FlowRecord = {
      starterId: actor.userId,
      harness,
      expiresAt: ttlEnd,
      flow: {
        ...base,
        kind: "host_command",
        status: "pending",
        message: `Sign in to ${driver.displayName} on the WildBots server, then check this account.`,
        expiresAt: new Date(ttlEnd).toISOString(),
      },
    };
    const login = driver.auth?.startLogin
      ? await driver.auth.startLogin(authContext(credential))
      : undefined;
    if (login?.kind === "device_code") {
      const expiresAt = Math.min(login.expiresAt ?? ttlEnd, ttlEnd);
      entry.expiresAt = expiresAt;
      entry.cancel = () => login.cancel();
      entry.flow = {
        ...base,
        kind: "device_code",
        status: "pending",
        url: login.url,
        userCode: login.userCode,
        message: `Open the link and enter the code to sign in to ${driver.displayName}.`,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      void login.completion.then(
        (status) => {
          const current = store.managedBots.getCredential(credential.id);
          if (current) record(current, status);
          if (status.state === "connected")
            settle(entry, "approved", `Signed in to ${driver.displayName}.`);
          else settle(entry, "error", status.detail ?? "The sign-in did not finish.");
        },
        (error: unknown) =>
          settle(entry, "error", errorMessage(error, "The sign-in did not finish.")),
      );
    } else if (login?.kind === "host_command") {
      entry.flow = {
        ...entry.flow,
        command: login.command,
        message: login.message,
      };
    }
    flows.set(flowId, entry);
    return entry.flow;
  }

  /** A host-command flow finishes when the CLI reports the account signed in. */
  async function pollHostCommand(entry: FlowRecord) {
    if (entry.flow.kind !== "host_command" || entry.flow.status !== "pending") return;
    if (entry.checkedAt !== undefined && now() - entry.checkedAt < HOST_COMMAND_POLL_MS) return;
    entry.checkedAt = now();
    const credential = store.managedBots.getCredential(entry.flow.accountId);
    if (!credential) return settle(entry, "error", "This account was deleted.");
    const status = await check(credential);
    record(credential, status);
    if (status.state === "connected") settle(entry, "approved", "Signed in.");
  }

  function cancelFlows(accountId: string) {
    for (const [flowId, entry] of flows) {
      if (entry.flow.accountId !== accountId) continue;
      void entry.cancel?.().catch(() => undefined);
      flows.delete(flowId);
    }
  }

  // --- Public operations -----------------------------------------------------------------------

  return {
    async listOverview(
      actor: ProviderAccountActor,
      options: { refresh?: boolean; autoCheck?: boolean } = {},
    ): Promise<ProviderAccountsOverview> {
      const refresh = options.refresh === true;
      const autoCheck = options.autoCheck !== false;
      const visibleCredentials = store.managedBots
        .listCredentials()
        .filter((credential) => visible(credential, actor));
      const checkedCredentials = autoCheck
        ? await Promise.all(
            visibleCredentials.map(async (credential) => {
              // Skip if checked recently unless an explicit refresh was requested.
              const fresh =
                !refresh &&
                credential.checkedAt !== undefined &&
                now() - credential.checkedAt < probeTtlMs;
              if (fresh) return credential;
              if (refresh) accountChecks.delete(credential.id);
              const status = await withDeadline(
                cached(accountChecks, credential.id, () => check(credential)).catch(
                  (): HarnessAuthStatus | undefined => undefined,
                ),
                probeTimeoutMs,
                () => undefined,
              );
              return status ? record(credential, status) : credential;
            }),
          )
        : visibleCredentials;
      const accounts = checkedCredentials.map((credential) => toAccount(credential, actor));
      const methods = await Promise.all(
        registered.map((driver) => methodFor(driver, actor.canManageHousehold, refresh)),
      );
      return {
        accounts,
        methods,
        canManageHousehold: actor.canManageHousehold,
      };
    },

    async updateProvider(
      actor: ProviderAccountActor,
      harnessInput: string,
    ): Promise<ProviderUpdateResult> {
      if (!actor.canManageHousehold) {
        throw forbidden("Only a household admin can update provider CLIs.");
      }
      const harness = normalizeHarnessId(harnessInput);
      const driver = harness && drivers[harness];
      if (!harness || !driver) throw new NotFound("Provider not found.");
      if (!updater) {
        throw new Conflict("Provider updates are unavailable on this runtime.");
      }
      const before = await driver.probe().catch((): HarnessProbeResult => ({ available: false }));
      const outcome = await updater.update(harness, before.version);
      probes.delete(harness);
      hostLogins.delete(harness);
      driver.invalidateModels?.();
      const method = await methodFor(driver, actor.canManageHousehold, true);
      return { method, message: outcome.message };
    },

    resolveUsageTarget(
      actor: ProviderAccountActor,
      id: string,
    ): ProviderUsageAccountTarget | undefined {
      const credential = store.managedBots.getCredential(id);
      if (!credential || !visible(credential, actor)) return undefined;
      const harness = harnessOf(credential);
      const source = credentialSourceOf(credential);
      try {
        const ctx = authContext(credential);
        return {
          harness,
          vendor: credential.vendor,
          source,
          env: ctx.env,
          unsetEnv: ctx.unsetEnv,
        };
      } catch {
        return {
          harness,
          vendor: credential.vendor,
          source,
        };
      }
    },

    async createAccount(
      actor: ProviderAccountActor,
      input: CreateProviderAccountInput,
    ): Promise<{ account: ProviderAccount; flow?: ProviderLoginFlow }> {
      const harness = normalizeHarnessId(input.harness);
      const driver = harness && drivers[harness];
      if (!harness || !driver) throw new InvalidInput("Choose a harness installed on the server.");
      const method = PROVIDER_METHODS[harness];
      if (!method.sources.includes(input.source))
        throw new InvalidInput(`${driver.displayName} cannot connect that way.`);
      if (input.scope === "household" && !actor.canManageHousehold)
        throw forbidden("Only a household admin can add a household account.");
      if (input.source === "host_env" && !actor.canManageHousehold)
        throw forbidden("Only a household admin can use a server environment key.");
      if (input.source === "cli_login" && input.scope === "household")
        throw new InvalidInput(
          "A CLI sign-in belongs to one person. Household assistants can still use it.",
        );
      if (input.source === "cli_login" && input.useHostHome === true && !actor.canManageHousehold)
        throw forbidden("Only a household admin can use the server's own CLI sign-in.");
      if (input.source === "cli_login" && input.useHostHome !== true && harness === "antigravity")
        throw new InvalidInput(
          "Antigravity CLI sign-in uses the server's own login. Ask a household admin to connect the server sign-in, or use a Gemini API key.",
        );
      if (input.vendor !== undefined && input.vendor !== method.vendor && harness !== "pi")
        throw new InvalidInput(`${driver.displayName} uses ${method.vendor} accounts.`);
      const envVar =
        input.source === "host_env"
          ? validEnvVar(harness, input.envVar ?? method.envVar)
          : undefined;
      const vendor =
        input.vendor ??
        (harness === "pi" && envVar ? inferVendorFromEnvVar(envVar) : method.vendor);
      const id = `acct_${randomBytes(12).toString("base64url")}`;
      const label =
        input.label?.trim().slice(0, MAX_ACCOUNT_LABEL) ||
        `${driver.displayName} ${SOURCE_LABELS[input.source]}`;
      const ownerId = input.scope === "personal" ? actor.userId : undefined;
      const base = {
        id,
        label,
        vendor,
        allowedHarnesses: [harness],
        source: input.source,
        ...(ownerId ? { ownerId } : {}),
      };

      if (input.source === "cli_login") {
        const useHostHome = input.useHostHome === true;
        let credential = store.managedBots.upsertCredential({
          ...base,
          kind: "subscription",
          useHostHome,
        });
        if (useHostHome) {
          // The host CLI may already be signed in: connect it in one step.
          credential = record(credential, await check(credential));
          if (credential.lastState === "connected")
            return { account: toAccount(credential, actor) };
        } else {
          credential = record(credential, {
            state: "signed_out",
            detail: "Finish signing in.",
          });
        }
        try {
          const flow = await startFlow(credential, actor);
          return { account: toAccount(credential, actor), flow };
        } catch (error) {
          // The account stays so the person can retry sign-in from its row.
          credential = record(credential, {
            state: "signed_out",
            detail: errorMessage(error, "Sign-in could not start."),
          });
          return { account: toAccount(credential, actor) };
        }
      }

      if (input.source === "host_env") {
        let credential = store.managedBots.upsertCredential({
          ...base,
          kind: "api_key",
          envVar: envVar!,
        });
        credential = record(credential, await check(credential));
        return { account: toAccount(credential, actor) };
      }

      const key = validApiKey(input.apiKey);
      const status = await vetKey(driver, key, vendor);
      const scope = providerKeyScope(base);
      const credential = store.transaction(() => {
        const saved = store.managedBots.upsertCredential({
          ...base,
          kind: "api_key",
          keyHint: keyHintOf(key),
        });
        store.secrets.setSecret(scope, providerKeySecretName(id), key, actor.userId);
        return saved;
      });
      return { account: toAccount(record(credential, status), actor) };
    },

    async updateAccount(
      actor: ProviderAccountActor,
      id: string,
      input: UpdateProviderAccountInput,
    ): Promise<ProviderAccount> {
      let credential = managedAccount(id, actor);
      const label = input.label?.trim().slice(0, MAX_ACCOUNT_LABEL);
      if (input.label !== undefined && !label) throw new InvalidInput("Enter a name.");
      if (input.apiKey !== undefined && credentialSourceOf(credential) !== "stored_key")
        throw new InvalidInput("Only a stored API key can be replaced.");
      const key = input.apiKey === undefined ? undefined : validApiKey(input.apiKey);
      const driver = driverOf(credential);
      const status = key && driver ? await vetKey(driver, key, credential.vendor) : undefined;
      credential = store.transaction(() => {
        const current = managedAccount(id, actor);
        const saved = store.managedBots.upsertCredential({
          ...current,
          ...(label ? { label } : {}),
          ...(key ? { keyHint: keyHintOf(key) } : {}),
          updatedAt: now(),
        });
        if (key)
          store.secrets.setSecret(
            providerKeyScope(current),
            providerKeySecretName(id),
            key,
            actor.userId,
          );
        return saved;
      });
      if (status) {
        credential = record(credential, status);
        changed(credential);
      }
      return toAccount(credential, actor);
    },

    async deleteAccount(actor: ProviderAccountActor, id: string): Promise<void> {
      const credential = managedAccount(id, actor);
      const users = store.managedBots.botsUsingCredential(id);
      if (users.length) {
        const seen = users.filter((bot) => bot.shared || bot.ownerId === actor.userId);
        const hidden = users.length - seen.length;
        const names = [
          ...seen.map((bot) => bot.name),
          ...(hidden ? [`${hidden} other assistant${hidden === 1 ? "" : "s"}`] : []),
        ];
        throw new Conflict(`Move ${names.join(", ")} to another account before deleting this one.`);
      }
      cancelFlows(id);
      store.transaction(() => {
        store.managedBots.deleteCredential(id);
        store.secrets.deleteSecret(providerKeyScope(credential), providerKeySecretName(id));
      });
      if (usesIsolatedHome(credential, harnessOf(credential)))
        await rm(accountAuthRoot(authRoot, id), {
          recursive: true,
          force: true,
        });
      changed(credential);
    },

    async checkAccount(actor: ProviderAccountActor, id: string): Promise<ProviderAccount> {
      const credential = visibleAccount(id, actor);
      const status = await check(credential);
      return toAccount(record(credential, status), actor);
    },

    async startSignIn(actor: ProviderAccountActor, id: string): Promise<ProviderLoginFlow> {
      const credential = managedAccount(id, actor);
      if (credentialSourceOf(credential) !== "cli_login")
        throw new InvalidInput("Only a CLI sign-in account signs in. Replace its key instead.");
      if (!usesIsolatedHome(credential, harnessOf(credential)) && !actor.canManageHousehold)
        throw forbidden("Only a household admin can sign in to the server's own CLI login.");
      return startFlow(credential, actor);
    },

    async signOut(actor: ProviderAccountActor, id: string): Promise<ProviderAccount> {
      const credential = managedAccount(id, actor);
      const harness = harnessOf(credential);
      if (credentialSourceOf(credential) !== "cli_login")
        throw new InvalidInput("Delete or replace this API key instead.");
      if (!usesIsolatedHome(credential, harness))
        throw new Conflict(
          "This account uses the server's own CLI login. Sign out on the server, or delete this account.",
        );
      cancelFlows(id);
      const driver = drivers[harness];
      if (driver?.auth?.logout) {
        try {
          await driver.auth.logout(authContext(credential));
        } catch {
          // A CLI that cannot log out still loses the login when its home is cleared.
        }
      }
      await rm(accountAuthRoot(authRoot, id), { recursive: true, force: true });
      const updated = record(credential, {
        state: "signed_out",
        detail: "Signed out.",
      });
      changed(updated);
      return toAccount(updated, actor);
    },

    async getFlow(actor: ProviderAccountActor, flowId: string): Promise<ProviderLoginFlow> {
      const entry = starterFlow(flowId, actor);
      await pollHostCommand(entry).catch(() => undefined);
      return entry.flow;
    },

    async cancelFlow(actor: ProviderAccountActor, flowId: string): Promise<ProviderLoginFlow> {
      const entry = starterFlow(flowId, actor);
      if (entry.flow.status === "pending") {
        const cancel = entry.cancel;
        settle(entry, "cancelled", "Sign-in cancelled.");
        await cancel?.().catch(() => undefined);
      }
      return entry.flow;
    },

    /** Cancels every pending sign-in, as on shutdown. */
    async close() {
      await Promise.allSettled(
        [...flows.values()].map((entry) => entry.cancel?.() ?? Promise.resolve()),
      );
      flows.clear();
    },
  };
}
