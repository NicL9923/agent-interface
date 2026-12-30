import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { Conflict, InvalidInput, NotFound } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type { AttentionRequest } from "../../shared/types.js";
import { newOriginNeedsPassword } from "../../shared/vault.js";
import type {
  ProfileVault,
  SecureRequest,
  SecureRequestMethod,
  VaultItemScope,
  VaultLogin,
  VaultRequest,
  VaultResponse,
  VaultSecret,
  VaultSource,
} from "../../shared/vault.js";
import { httpError } from "../http-error.js";
import type { SecretInputOutcome } from "../mcp/wildbots-mcp.js";
import {
  isReservedSecretName,
  resolveSecretWriteScope,
  visibleScopes,
  type SecretScope,
} from "../store-secrets.js";
import type { Store } from "../store.js";

const LOGIN_PREFIX = "login:";
const IDENTIFIER_TYPES = new Set(["email", "phone", "username"]);
const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface StoredLogin {
  id: string;
  kind?: string | undefined;
  label: string;
  origin: string;
  identifierType: "email" | "phone" | "username";
  identifier: string;
  password?: string | undefined;
  otpSecret?: string | undefined;
  createdAt?: string | undefined;
  allowedOrigins?: string[] | undefined;
}

export function parseStoredLogin(secretName: string, rawJson: string): StoredLogin | undefined {
  let parsed: Partial<StoredLogin>;
  try {
    parsed = JSON.parse(rawJson) as Partial<StoredLogin>;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const id =
    typeof parsed.id === "string" && parsed.id.trim()
      ? parsed.id.trim()
      : secretName.slice(LOGIN_PREFIX.length);
  const label = typeof parsed.label === "string" ? parsed.label.trim() : "";
  const origin = typeof parsed.origin === "string" ? parsed.origin.trim() : "";
  const identifier = typeof parsed.identifier === "string" ? parsed.identifier.trim() : "";
  if (!id || !label || !origin || !identifier) return undefined;
  const identifierType = IDENTIFIER_TYPES.has(parsed.identifierType ?? "")
    ? (parsed.identifierType as VaultLogin["identifierType"])
    : "username";
  return {
    id,
    ...(typeof parsed.kind === "string" ? { kind: parsed.kind } : {}),
    label,
    origin,
    identifierType,
    identifier,
    ...(typeof parsed.password === "string" ? { password: parsed.password } : {}),
    ...(typeof parsed.otpSecret === "string" ? { otpSecret: parsed.otpSecret } : {}),
    ...(typeof parsed.createdAt === "string" && parsed.createdAt.trim()
      ? { createdAt: parsed.createdAt }
      : {}),
    allowedOrigins: Array.isArray(parsed.allowedOrigins)
      ? parsed.allowedOrigins.filter((item): item is string => typeof item === "string")
      : [origin],
  };
}

export type LoginInputOutcome =
  | { status: "cancelled" }
  | { status: "saved"; loginId: string; origin: string; identifier: string; label: string };

/** `origin` is where the code will be entered. The other fields are the assistant's words. */
export type CodeInputRequest = {
  origin: string;
  description?: string | undefined;
  hint?: string | undefined;
};
export type CodeInputOutcome = { status: "cancelled" } | { status: "submitted"; code: string };

type PendingSecureEntry = {
  id: string;
  botId: string;
  epoch: string;
  sessionId: string;
  method: SecureRequestMethod;
  attention: AttentionRequest;
  requestedBy?: string | undefined;
  expectedOrigin?: string | undefined;
  loginLabel?: string | undefined;
  settle: (outcome: unknown) => void;
};

const LOCAL_SOURCE: VaultSource = {
  name: "local",
  displayName: "WildBots vault",
  enabled: true,
  needsUnlock: false,
  unlocked: true,
  installed: true,
  canToggle: false,
  canUnlock: false,
  canLock: false,
};

export function normalizeVaultOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InvalidInput("Enter a valid http:// or https:// site address.");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname && url.pathname !== "/")
  )
    throw new InvalidInput("Enter only the site origin, such as https://example.com.");
  return url.origin;
}

function inferIdentifierType(identifier: string): VaultLogin["identifierType"] {
  if (identifier.includes("@")) return "email";
  if (/^[+\d][\d\s().-]{5,}$/.test(identifier)) return "phone";
  return "username";
}

function validateSecretName(raw: string): string {
  const name = raw.trim();
  if (!name || !SECRET_NAME.test(name) || isReservedSecretName(name))
    throw new InvalidInput(
      "Secret names use letters, numbers, dots, dashes, and underscores, up to 128 characters.",
    );
  return name;
}

function sanitizeToken(value: string, fallback: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 200);
  return cleaned || fallback;
}

function toVaultLogin(
  secretName: string,
  rawJson: string,
  createdAtMs: number,
  scope: VaultItemScope = "bot",
): VaultLogin | undefined {
  const parsed = parseStoredLogin(secretName, rawJson);
  if (!parsed) return undefined;
  return {
    id: parsed.id,
    kind: "login",
    label: parsed.label,
    origin: parsed.origin,
    createdAt: parsed.createdAt ?? new Date(createdAtMs).toISOString(),
    identifier: parsed.identifier,
    identifierType: parsed.identifierType,
    hasOtp: typeof parsed.otpSecret === "string" && parsed.otpSecret.trim().length > 0,
    backend: "local",
    scope,
    canRemove: true,
  };
}

export interface NativeVaultService {
  handle: (input: VaultRequest) => Promise<VaultResponse>;
  requestSecret(
    input: {
      botId: string;
      name: string;
      prompt: string;
      requestedBy?: string | undefined;
      epoch: string;
      sessionId: string;
    },
    signal: AbortSignal,
  ): Promise<SecretInputOutcome>;
  requestLogin(
    input: {
      botId: string;
      origin: string;
      label: string;
      purpose: string;
      requestedBy?: string | undefined;
      epoch: string;
      sessionId: string;
    },
    signal: AbortSignal,
  ): Promise<LoginInputOutcome>;
  requestCode(
    input: CodeInputRequest & {
      botId: string;
      requestedBy?: string | undefined;
      epoch: string;
      sessionId: string;
    },
    signal: AbortSignal,
  ): Promise<CodeInputOutcome>;
  listPending(botId: string): AttentionRequest[];
  hasPending(botId: string): boolean;
  cancelPending(botId: string, options?: { sessionId?: string; actor?: string }): void;
  close(): void;
}

/**
 * Serves bot-scoped encrypted logins, named secrets, and live in-chat secure requests
 * backed by `store.secrets` (`bot_secrets`). Passwords, OTP seeds, and secret values are
 * encrypted at rest with AES-256-GCM and never returned by `overview`.
 */
export function createNativeVaultService({
  store,
  requireBot,
  onChanged,
}: {
  store: Store;
  requireBot: (id: string) => ManagedBotRecord;
  onChanged?: (botId: string) => void;
}): NativeVaultService {
  const pending = new Map<string, PendingSecureEntry>();

  function resolveWriteScope(
    bot: ManagedBotRecord,
    requested: VaultItemScope | undefined,
    canManageHousehold: boolean,
  ): SecretScope {
    return resolveSecretWriteScope(
      bot,
      requested,
      canManageHousehold,
      "Only a household integration administrator can change household vault entries.",
    );
  }

  function scopesForBot(bot: ManagedBotRecord): SecretScope[] {
    return visibleScopes({
      botId: bot.id,
      ownerId: bot.ownerId || undefined,
      shared: bot.shared,
    });
  }

  function saveLoginRecord(
    bot: ManagedBotRecord,
    input: {
      label: string;
      origin: string;
      identifierType: VaultLogin["identifierType"];
      identifier: string;
      password: string;
      otpSecret?: string;
      scope?: VaultItemScope;
      actor?: string;
      canManageHousehold: boolean;
    },
  ): { id: string; origin: string; identifier: string; label: string } {
    const label = input.label.trim();
    const identifier = input.identifier.trim();
    if (!label || !identifier || !input.password)
      throw new InvalidInput("Enter a label, sign-in identifier, and password.");
    if (!IDENTIFIER_TYPES.has(input.identifierType))
      throw new InvalidInput("Choose email, phone, or username.");
    const origin = normalizeVaultOrigin(input.origin);
    const id = `vault_${randomBytes(6).toString("hex")}`;
    const otpSecret = input.otpSecret?.trim() || undefined;
    const payload: StoredLogin = {
      id,
      kind: "login",
      label,
      origin,
      identifierType: input.identifierType,
      identifier,
      password: input.password,
      ...(otpSecret ? { otpSecret } : {}),
      createdAt: new Date().toISOString(),
      allowedOrigins: [origin],
    };
    store.secrets.setSecret(
      resolveWriteScope(bot, input.scope, input.canManageHousehold),
      `${LOGIN_PREFIX}${id}`,
      JSON.stringify(payload),
      input.actor?.trim() || "vault",
    );
    return { id, origin, identifier, label };
  }

  function registerPending<T>(
    entry: Omit<PendingSecureEntry, "id" | "settle" | "cleanup" | "attention"> & {
      title: string;
      detail: string;
      secure: SecureRequest;
    },
    signal: AbortSignal,
    cancelledValue: T,
  ): Promise<T> {
    if (signal.aborted) return Promise.resolve(cancelledValue);
    const id = `sr_${randomBytes(8).toString("hex")}`;
    return new Promise<T>((resolve) => {
      let done = false;
      const finish = (outcome: T) => {
        if (done) return;
        done = true;
        pending.delete(id);
        cleanup();
        onChanged?.(entry.botId);
        resolve(outcome);
      };
      const listener = addAbortListener(signal, () => finish(cancelledValue));
      const cleanup = () => listener[Symbol.dispose]();
      pending.set(id, {
        id,
        botId: entry.botId,
        epoch: entry.epoch,
        sessionId: entry.sessionId,
        method: entry.method,
        requestedBy: entry.requestedBy,
        expectedOrigin: entry.expectedOrigin,
        loginLabel: entry.loginLabel,
        attention: {
          id,
          kind: "secure",
          title: entry.title,
          detail: entry.detail,
          secure: entry.secure,
        },
        settle: (outcome) => finish(outcome as T),
      });
      onChanged?.(entry.botId);
    });
  }

  async function handle(input: VaultRequest): Promise<VaultResponse> {
    const bot = requireBot(input.profile);
    switch (input.operation) {
      case "overview": {
        const allowHouseholdWrite = input.canManageHousehold === true;
        const items: VaultLogin[] = [];
        const secrets: VaultSecret[] = [];
        const seenLogins = new Set<string>();
        const seenSecrets = new Set<string>();
        const sources: VaultSource[] = [{ ...LOCAL_SOURCE }];
        for (const scope of scopesForBot(bot)) {
          const canRemove = scope.kind === "household" ? allowHouseholdWrite : true;
          const allRows = store.secrets.listScopeSecrets(scope);
          for (const row of allRows) {
            if (row.name.startsWith(LOGIN_PREFIX)) {
              const item = toVaultLogin(row.name, row.value, row.createdAt, scope.kind);
              if (item && !seenLogins.has(item.id)) {
                seenLogins.add(item.id);
                items.push({ ...item, canRemove });
              }
            } else if (!isReservedSecretName(row.name) && !seenSecrets.has(row.name)) {
              seenSecrets.add(row.name);
              secrets.push({
                id: row.id,
                name: row.name,
                createdAt: new Date(row.createdAt).toISOString(),
                updatedAt: new Date(row.updatedAt).toISOString(),
                scope: scope.kind,
                canRemove,
              });
            }
          }
        }
        if (store.secrets.hasHeadnetVault()) {
          let headnetHealthy = true;
          let headnetDetail = "Managed read-only remote vault connected.";
          let headnetCount = 0;
          try {
            for (const scope of scopesForBot(bot)) {
              const remoteNames = await store.secrets.listHeadnetScopeSecrets(scope);
              for (const name of remoteNames) {
                if (seenSecrets.has(name)) continue;
                seenSecrets.add(name);
                headnetCount += 1;
                const nowIso = new Date().toISOString();
                secrets.push({
                  id: `headnet:${scope.kind}:${name}`,
                  name,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                  scope: scope.kind,
                  backend: "headnet",
                  canRemove: false,
                });
              }
            }
            headnetDetail = headnetCount
              ? `Connected (${headnetCount} managed secret${headnetCount === 1 ? "" : "s"} available).`
              : "Connected (no remote secrets in this assistant's scopes).";
          } catch {
            headnetHealthy = false;
            headnetDetail = "Headnet Vault could not be reached right now.";
          }
          sources.push({
            name: "headnet",
            displayName: "Headnet Vault",
            enabled: true,
            needsUnlock: false,
            unlocked: headnetHealthy,
            installed: true,
            canToggle: false,
            canUnlock: false,
            canLock: false,
            detail: headnetDetail,
          });
        }
        return {
          botId: bot.id,
          profile: bot.id,
          scope: "profile",
          owner: "WildBots",
          notice:
            "Logins and secrets are encrypted in this assistant's WildBots vault and never printed in chat.",
          canManageHousehold: allowHouseholdWrite,
          items,
          secrets,
          sources,
        } satisfies ProfileVault;
      }
      case "add_login": {
        const saved = saveLoginRecord(bot, {
          ...input.login,
          ...(input.actor !== undefined ? { actor: input.actor } : {}),
          canManageHousehold: input.canManageHousehold === true,
        });
        return { id: saved.id };
      }
      case "update_login": {
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(input.itemId))
          throw new InvalidInput("Invalid login identifier.");
        const key = `${LOGIN_PREFIX}${input.itemId}`;
        const allowHouseholdWrite = input.canManageHousehold === true;
        const candidateScopes = input.login.scope
          ? [resolveWriteScope(bot, input.login.scope, allowHouseholdWrite)]
          : scopesForBot(bot);
        let foundScope: SecretScope | undefined;
        let existing: StoredLogin | undefined;
        for (const scope of candidateScopes) {
          const row = store.secrets.listScopeSecrets(scope).find((entry) => entry.name === key);
          if (!row) continue;
          if (scope.kind === "household" && !allowHouseholdWrite) {
            throw httpError(
              403,
              "Only a household integration administrator can change household vault entries.",
            );
          }
          try {
            existing = JSON.parse(row.value) as StoredLogin;
            foundScope = scope;
            break;
          } catch {
            /* Ignore malformed login row. */
          }
        }
        if (!foundScope || !existing) throw new NotFound("Saved login not found.");
        const label = input.login.label !== undefined ? input.login.label.trim() : existing.label;
        const identifier =
          input.login.identifier !== undefined
            ? input.login.identifier.trim()
            : existing.identifier;
        const identifierType = input.login.identifierType ?? existing.identifierType;
        if (!label || !identifier) throw new InvalidInput("Enter a label and sign-in identifier.");
        if (!IDENTIFIER_TYPES.has(identifierType))
          throw new InvalidInput("Choose email, phone, or username.");
        const origin =
          input.login.origin !== undefined
            ? normalizeVaultOrigin(input.login.origin)
            : existing.origin;
        // The website is what a saved password is bound to, and the person editing may not be the
        // one who saved it, so another website starts from what this person enters.
        const moved = origin !== existing.origin;
        if (moved && !input.login.password) throw new InvalidInput(newOriginNeedsPassword);
        const password = input.login.password ?? existing.password;
        const otpSecret = input.login.clearOtp
          ? undefined
          : input.login.otpSecret !== undefined
            ? input.login.otpSecret.trim() || undefined
            : moved
              ? undefined
              : existing.otpSecret;
        const nextPayload: StoredLogin = {
          ...existing,
          label,
          origin,
          identifierType,
          identifier,
          password,
          allowedOrigins: [origin],
        };
        if (otpSecret) nextPayload.otpSecret = otpSecret;
        else delete nextPayload.otpSecret;
        store.secrets.setSecret(
          foundScope,
          key,
          JSON.stringify(nextPayload),
          input.actor?.trim() || "vault",
        );
        return { id: existing.id };
      }
      case "remove_login": {
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(input.itemId))
          throw new InvalidInput("Invalid login identifier.");
        const key = `${LOGIN_PREFIX}${input.itemId}`;
        const allowHouseholdWrite = input.canManageHousehold === true;
        if (input.scope) {
          const removed = store.secrets.deleteSecret(
            resolveWriteScope(bot, input.scope, allowHouseholdWrite),
            key,
          );
          return { removed };
        }
        for (const scope of scopesForBot(bot)) {
          if (scope.kind === "household" && !allowHouseholdWrite) continue;
          if (store.secrets.deleteSecret(scope, key)) return { removed: true };
        }
        return { removed: false };
      }
      case "add_secret": {
        const name = validateSecretName(input.secret.name);
        if (!input.secret.value || input.secret.value.length > 20_000)
          throw new InvalidInput("Enter a secret value.");
        store.secrets.setSecret(
          resolveWriteScope(bot, input.secret.scope, input.canManageHousehold === true),
          name,
          input.secret.value,
          input.actor?.trim() || "vault",
        );
        return { name };
      }
      case "remove_secret": {
        const name = validateSecretName(input.name);
        const allowHouseholdWrite = input.canManageHousehold === true;
        if (input.id !== undefined) {
          const secretId = input.id.trim();
          if (!secretId) throw new InvalidInput("Invalid secret identifier.");
          const requestedScope = input.scope
            ? resolveWriteScope(bot, input.scope, allowHouseholdWrite)
            : undefined;
          const existing = store.secrets.getSecretById(secretId);
          if (!existing || existing.name !== name || isReservedSecretName(existing.name)) {
            return { removed: false };
          }
          const visible = scopesForBot(bot).some(
            (scope) => scope.kind === existing.scope.kind && scope.id === existing.scope.id,
          );
          if (!visible) return { removed: false };
          if (
            requestedScope &&
            (existing.scope.kind !== requestedScope.kind || existing.scope.id !== requestedScope.id)
          ) {
            return { removed: false };
          }
          if (existing.scope.kind === "household" && !allowHouseholdWrite) {
            throw httpError(
              403,
              "Only a household integration administrator can change household vault entries.",
            );
          }
          const removed = store.secrets.deleteSecretById(secretId, [existing.scope], name);
          return { removed };
        }
        // Legacy callers omitting both id and scope target strictly the bot's own scope, never cascading.
        const targetScope = resolveWriteScope(bot, input.scope ?? "bot", allowHouseholdWrite);
        const removed = store.secrets.deleteSecret(targetScope, name);
        return { removed };
      }
      case "answer": {
        const entry = pending.get(input.requestId);
        if (
          !entry ||
          entry.botId !== bot.id ||
          entry.epoch !== input.answer.epoch ||
          entry.sessionId !== input.answer.sessionId ||
          entry.method !== input.answer.method
        )
          return { status: "expired" };
        if (entry.requestedBy && entry.requestedBy !== input.actor)
          throw new Conflict("Only the member whose request this is can answer or cancel it.");
        if ("cancel" in input.answer) {
          entry.settle({ status: "cancelled" });
          return { status: "ok" };
        }
        if (entry.method === "secret" && "value" in input.answer) {
          entry.settle({
            status: "submitted",
            save: { value: input.answer.value, createdBy: input.actor },
          } satisfies SecretInputOutcome);
          return { status: "ok" };
        }
        if (entry.method === "vault.save_login" && "identifier" in input.answer) {
          if (entry.expectedOrigin && input.answer.origin !== entry.expectedOrigin)
            throw new Conflict("The website address did not match this login request.");
          const origin = entry.expectedOrigin ?? input.answer.origin;
          if (!origin) throw new InvalidInput("A website address is required.");
          const identifier = input.answer.identifier.trim();
          const saved = saveLoginRecord(bot, {
            label: entry.loginLabel || new URL(origin).host,
            origin,
            identifierType: inferIdentifierType(identifier),
            identifier,
            password: input.answer.password,
            actor: input.actor,
            canManageHousehold: false,
          });
          entry.settle({
            status: "saved",
            loginId: saved.id,
            origin: saved.origin,
            identifier: saved.identifier,
            label: saved.label,
          } satisfies LoginInputOutcome);
          return { status: "ok" };
        }
        if (entry.method === "vault.code" && "value" in input.answer) {
          entry.settle({
            status: "submitted",
            code: input.answer.value,
          } satisfies CodeInputOutcome);
          return { status: "ok" };
        }
        return { status: "expired" };
      }
    }
  }

  return {
    handle,
    requestSecret(input, signal) {
      requireBot(input.botId);
      const name = validateSecretName(input.name);
      const prompt = input.prompt.trim();
      if (!prompt) throw new InvalidInput("Enter a prompt describing the requested secret.");
      const epoch = sanitizeToken(input.epoch, "epoch");
      const sessionId = sanitizeToken(input.sessionId, "session");
      const requestedBy = input.requestedBy?.trim() || undefined;
      return registerPending<SecretInputOutcome>(
        {
          botId: input.botId,
          epoch,
          sessionId,
          method: "secret",
          requestedBy,
          title: `Enter ${name}`,
          detail: prompt,
          secure: {
            epoch,
            sessionId,
            method: "secret",
            envVar: name,
            prompt,
            ...(requestedBy ? { requestedBy: { id: requestedBy } } : {}),
          },
        },
        signal,
        { status: "cancelled" },
      );
    },
    requestLogin(input, signal) {
      requireBot(input.botId);
      const origin = normalizeVaultOrigin(input.origin);
      const site = new URL(origin).host;
      const label = input.label.trim() || site;
      const purpose = input.purpose.trim() || `Sign in to ${site}.`;
      const epoch = sanitizeToken(input.epoch, "epoch");
      const sessionId = sanitizeToken(input.sessionId, "session");
      const requestedBy = input.requestedBy?.trim() || undefined;
      return registerPending<LoginInputOutcome>(
        {
          botId: input.botId,
          epoch,
          sessionId,
          method: "vault.save_login",
          requestedBy,
          expectedOrigin: origin,
          loginLabel: label,
          // Server-written, as for a code: the assistant's words appear only in `explicit`.
          title: `Save login for ${site}`,
          detail: `Enter your sign-in for ${site}. WildBots fills the password only on that website.`,
          secure: {
            epoch,
            sessionId,
            method: "vault.save_login",
            origin,
            site,
            explicit: {
              label,
              purpose,
              profile: input.botId,
              ...(requestedBy ? { requestedBy: { id: requestedBy } } : {}),
            },
          },
        },
        signal,
        { status: "cancelled" },
      );
    },
    requestCode(input, signal) {
      requireBot(input.botId);
      const origin = normalizeVaultOrigin(input.origin);
      const site = new URL(origin).host;
      const named = input.description?.trim();
      const description = named && named !== site ? named : undefined;
      const hint = input.hint?.trim() || undefined;
      const requestedBy = input.requestedBy?.trim() || undefined;
      const epoch = sanitizeToken(input.epoch, "epoch");
      const sessionId = sanitizeToken(input.sessionId, "session");
      return registerPending<CodeInputOutcome>(
        {
          botId: input.botId,
          epoch,
          sessionId,
          method: "vault.code",
          requestedBy,
          // Server-written, so every client names the address the code really goes to.
          title: `Verification code for ${site}`,
          detail: `Enter the one-time code for ${site}. WildBots enters it only on that website.`,
          secure: {
            epoch,
            sessionId,
            method: "vault.code",
            origin,
            site,
            ...(description ? { description } : {}),
            ...(hint ? { hint } : {}),
            ...(requestedBy ? { requestedBy: { id: requestedBy } } : {}),
          },
        },
        signal,
        { status: "cancelled" },
      );
    },
    listPending(botId) {
      return [...pending.values()]
        .filter((entry) => entry.botId === botId)
        .map((entry) => entry.attention);
    },
    hasPending(botId) {
      for (const entry of pending.values()) if (entry.botId === botId) return true;
      return false;
    },
    cancelPending(botId, options = {}) {
      for (const entry of [...pending.values()]) {
        if (entry.botId !== botId) continue;
        if (options.sessionId && entry.sessionId !== options.sessionId) continue;
        // Explicit login requests stay open when a different household member sends a chat message.
        if (options.actor && entry.requestedBy && entry.requestedBy !== options.actor) continue;
        entry.settle({ status: "cancelled" });
      }
    },
    close() {
      for (const entry of [...pending.values()]) entry.settle({ status: "cancelled" });
    },
  };
}
