export const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const VAULT_LIMITS = {
  label: 200,
  origin: 2048,
  identifier: 1000,
  password: 4096,
  otpSecret: 4000,
  secretName: 128,
  secretValue: 20_000,
  autoLockMs: 5 * 60_000,
} as const;

export function validOrigin(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/"
    );
  } catch {
    return false;
  }
}

/** Whether two valid addresses name one website, however each is written. */
export function sameOrigin(a: string, b: string): boolean {
  return new URL(a.trim()).origin === new URL(b.trim()).origin;
}

/** Why an edit was refused, and what the form says before it is sent. */
export const newOriginNeedsPassword =
  "Enter the password for the new website. A saved password or authenticator secret never moves to another website.";

export function validSecretName(value: string): boolean {
  return SECRET_NAME.test(value.trim());
}

/** Secrets share names across assistants' scopes and backends; prefer canonical server ID when present. */
export const secretKey = (secret: {
  id?: string;
  backend?: string;
  scope?: string;
  name: string;
}) => secret.id || `${secret.backend ?? "local"}:${secret.scope ?? "bot"}:${secret.name}`;

/** Statuses where a vault write may have taken effect and requires reloading before retrying. */
export function isUncertainVaultStatus(status: number): boolean {
  return status === 0 || status === 409 || status >= 500;
}

export type VaultSourceName = "local" | "headnet";
export type VaultItemScope = "bot" | "owner" | "household";
export interface VaultLogin {
  id: string;
  kind: "login";
  label: string;
  origin: string;
  createdAt: string;
  identifier: string;
  identifierType: "email" | "phone" | "username";
  hasOtp: boolean;
  backend: VaultSourceName;
  scope?: VaultItemScope;
  canRemove: boolean;
}
export interface VaultSource {
  name: VaultSourceName;
  displayName: string;
  enabled: boolean;
  needsUnlock: boolean;
  unlocked: boolean;
  installed: boolean;
  canToggle: boolean;
  canUnlock: boolean;
  canLock: boolean;
  detail?: string;
}
export interface VaultSecret {
  id?: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  scope?: VaultItemScope;
  backend?: VaultSourceName;
  canRemove: boolean;
}
export interface AddVaultSecret {
  name: string;
  value: string;
  scope?: VaultItemScope;
}
export interface ProfileVault {
  botId: string;
  profile: string;
  scope: "profile";
  owner: string;
  notice: string;
  canManageHousehold?: boolean;
  items: VaultLogin[];
  secrets?: VaultSecret[];
  sources: VaultSource[];
}
export interface AddVaultLogin {
  label: string;
  origin: string;
  identifierType: "email" | "phone" | "username";
  identifier: string;
  password: string;
  otpSecret?: string;
  scope?: VaultItemScope;
}
export interface UpdateVaultLogin {
  label?: string;
  origin?: string;
  identifierType?: "email" | "phone" | "username";
  identifier?: string;
  password?: string;
  otpSecret?: string;
  clearOtp?: boolean;
  scope?: VaultItemScope;
}
export type SecureRequestMethod = "vault.save_login" | "vault.code" | "secret";
interface SecureRequestOwner {
  epoch: string;
  sessionId: string;
}
/** A login the assistant asked for by address, with no browser page. Its text comes from the assistant. */
export interface ExplicitLoginRequest {
  label: string;
  purpose: string;
  profile: string;
  requestedBy?: SecureRequester;
}
/** The member whose task asked. Only they may answer or cancel. */
export type SecureRequester = { id: string; name?: string };
export type SecureRequest = SecureRequestOwner &
  (
    | { method: "vault.save_login"; origin: string; site: string; explicit?: ExplicitLoginRequest }
    /**
     * `site` is the host of `origin`, the only address the code is entered on. `description`
     * and `hint` are the assistant's own words.
     */
    | {
        method: "vault.code";
        site?: string;
        origin?: string;
        description?: string;
        hint?: string;
        requestedBy?: SecureRequester;
      }
    | { method: "secret"; envVar: string; prompt: string; requestedBy?: SecureRequester }
  );
/** The one member who may answer or cancel a request, when it belongs to one. */
export function secureRequester(request: SecureRequest | undefined): SecureRequester | undefined {
  if (request?.method === "vault.save_login") return request.explicit?.requestedBy;
  return request?.requestedBy;
}
export type SecureRequestAnswer = SecureRequestOwner &
  (
    | { method: SecureRequestMethod; cancel: true }
    /** An explicit-origin answer repeats the destination its card showed. */
    | { method: "vault.save_login"; identifier: string; password: string; origin?: string }
    | { method: "vault.code" | "secret"; value: string }
  );
export type VaultRequest =
  | { operation: "overview"; profile: string; canManageHousehold: boolean }
  | {
      operation: "add_login";
      profile: string;
      login: AddVaultLogin;
      actor?: string;
      canManageHousehold: boolean;
    }
  | {
      operation: "update_login";
      profile: string;
      itemId: string;
      login: UpdateVaultLogin;
      actor?: string;
      canManageHousehold: boolean;
    }
  | {
      operation: "remove_login";
      profile: string;
      itemId: string;
      scope?: VaultItemScope;
      canManageHousehold: boolean;
    }
  | {
      operation: "add_secret";
      profile: string;
      secret: AddVaultSecret;
      actor?: string;
      canManageHousehold: boolean;
    }
  | {
      operation: "remove_secret";
      profile: string;
      name: string;
      id?: string;
      scope?: VaultItemScope;
      canManageHousehold: boolean;
    }
  /** actor is the signed-in member, added by the server. */
  | {
      operation: "answer";
      profile: string;
      requestId: string;
      answer: SecureRequestAnswer;
      actor: string;
    };
export type VaultResponse =
  | ProfileVault
  | { id: string }
  | { name: string }
  | { removed: boolean }
  | { ok: true }
  | { status: "ok" | "expired" };
