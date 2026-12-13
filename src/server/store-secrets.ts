import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { InvalidInput } from "../shared/errors.js";
import { httpError } from "./http-error.js";
import type { StoreDatabase } from "./store-database.js";

export type SecretScope = { kind: "bot" | "owner" | "household"; id: string };
export type SecretBotContext = { botId: string; ownerId?: string; shared: boolean };

export interface HeadnetVaultClient {
  getSecret(name: string, scope: SecretScope): Promise<string | undefined>;
  listSecrets(scope: SecretScope): Promise<readonly string[]>;
}

type SecretMetadata = {
  id: string;
  scope: SecretScope;
  name: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
};

type SecretRow = {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  tag: Uint8Array;
};

const keyName = "wildbots_vault_key";
const keyCheckName = "wildbots_vault_key_check";
const householdScope: SecretScope = Object.freeze({ kind: "household", id: "" });
const reservedModelSecretPrefixes = [
  "login:",
  "mcp:",
  "integration_key:",
  "provider_key:",
] as const;

export function isReservedSecretName(name: string): boolean {
  return reservedModelSecretPrefixes.some((prefix) => name.startsWith(prefix));
}

function extractNestedSecretValues(name: string, rawValue: string): string[] {
  if (!name.startsWith("login:") && !name.startsWith("mcp:")) return [rawValue];
  try {
    const parsed = JSON.parse(rawValue) as Record<string, unknown>;
    const values: string[] = [];
    const secretFields = [
      "password",
      "otpSecret",
      "token",
      "accessToken",
      "refreshToken",
      "clientSecret",
    ];
    const collect = (obj: Record<string, unknown>) => {
      for (const field of secretFields) {
        const value = obj[field];
        if (typeof value === "string" && value.length >= 6) values.push(value);
      }
    };
    collect(parsed);
    if (parsed.oauth && typeof parsed.oauth === "object" && !Array.isArray(parsed.oauth)) {
      collect(parsed.oauth as Record<string, unknown>);
    }
    return values.length ? values : [rawValue];
  } catch {
    return [rawValue];
  }
}

export function visibleScopes(bot: SecretBotContext): SecretScope[] {
  return [
    { kind: "bot", id: bot.botId },
    ...(bot.shared === false && bot.ownerId ? [{ kind: "owner" as const, id: bot.ownerId }] : []),
    householdScope,
  ];
}

/**
 * Resolves a requested write scope (`bot`, `owner`, `household`) against a bot's ownership and
 * the caller's household-admin privilege. Single source shared by native integrations and vault.
 */
export function resolveSecretWriteScope(
  bot: { id: string; shared: boolean; ownerId?: string },
  requested: SecretScope["kind"] | undefined,
  canManageHousehold: boolean,
  householdForbiddenMessage: string,
): SecretScope {
  if (!requested || requested === "bot") return { kind: "bot", id: bot.id };
  if (requested === "household") {
    if (!canManageHousehold) throw httpError(403, householdForbiddenMessage);
    return householdScope;
  }
  if (bot.shared || !bot.ownerId) {
    throw new InvalidInput("Personal (owner) scope is only available for personal assistants.");
  }
  return { kind: "owner", id: bot.ownerId };
}

export function redactSecrets(text: string, knownSecretValues: Iterable<string>): string {
  const values = [...new Set(knownSecretValues)].filter((value) => value.length >= 6);
  if (!values.length || !text) return text;
  const pattern = values
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return text.replace(new RegExp(pattern, "g"), "[REDACTED]");
}

function associatedData(scope: SecretScope, name: string): Buffer {
  return Buffer.from(JSON.stringify([scope.kind, scope.id, name]));
}

/** Local writes always use SQLite. The adapter is queried only with scopes visible to the bot. */
export class SecretRepository {
  private readonly key: Buffer;
  private readonly headnetVault?: HeadnetVaultClient;
  private readonly returnedValues = new Map<string, Set<string>>();

  constructor(
    private readonly database: Pick<StoreDatabase, "db" | "transaction">,
    {
      key = process.env.WILDBOTS_VAULT_KEY,
      requireKey = false,
      headnetVault,
    }: {
      /** High-entropy random key (not a low-entropy passphrase); required in production so backups stay encrypted. */
      key?: string;
      /** When true, refuses to fall back to a database-stored key if `key` is unset. */
      requireKey?: boolean;
      headnetVault?: HeadnetVaultClient;
    } = {},
  ) {
    this.headnetVault = headnetVault;
    const loadKey = () => this.loadKey(key, requireKey);
    this.key = this.db.isTransaction ? loadKey() : database.transaction(loadKey);
  }

  private get db() {
    return this.database.db;
  }

  private loadKey(configured: string | undefined, requireKey: boolean): Buffer {
    const read = (name: string) =>
      (
        this.db.prepare("SELECT value FROM metadata WHERE key=?").get(name) as
          | { value: string }
          | undefined
      )?.value;
    const insert = (name: string, value: string) =>
      this.db.prepare("INSERT INTO metadata(key,value) VALUES(?,?)").run(name, value);
    if (requireKey && configured === undefined)
      throw new Error(
        "WILDBOTS_VAULT_KEY is required so the vault key stays outside the database.",
      );
    if (configured !== undefined && !configured.trim())
      throw new Error("WILDBOTS_VAULT_KEY must not be empty.");
    const saved = read(keyName);
    const key =
      configured === undefined
        ? saved === undefined
          ? randomBytes(32)
          : Buffer.from(saved, "base64url")
        : createHash("sha256").update("wildbots:mini-vault\0").update(configured).digest();
    if (key.length !== 32) throw new Error("Invalid stored WildBots vault key.");

    const check = createHash("sha256")
      .update("wildbots:mini-vault:check\0")
      .update(key)
      .digest("hex");
    const previous = read(keyCheckName);
    if (previous !== undefined && previous !== check)
      throw new Error("The configured WildBots vault key differs from the vault's original key.");
    if (previous === undefined) insert(keyCheckName, check);
    if (configured === undefined && saved === undefined) insert(keyName, key.toString("base64url"));
    return key;
  }

  /** The caller must authorize the human who writes to the requested scope. */
  setSecret(scope: SecretScope, name: string, value: string, createdBy: string): SecretMetadata {
    if (
      (scope.kind === "household" ? scope.id !== "" : !scope.id.trim()) ||
      !name.trim() ||
      !value ||
      !createdBy.trim()
    )
      throw new InvalidInput("A secret requires a scope, name, value, and creator.");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(associatedData(scope, name));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    const now = Date.now();
    const record = this.db
      .prepare(
        `INSERT INTO bot_secrets(id,scope_kind,scope_id,name,ciphertext,iv,tag,created_by,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_kind,scope_id,name) DO UPDATE SET
       ciphertext=excluded.ciphertext,iv=excluded.iv,tag=excluded.tag,updated_at=excluded.updated_at
       RETURNING id,created_by AS createdBy,created_at AS createdAt,updated_at AS updatedAt`,
      )
      .get(
        randomUUID(),
        scope.kind,
        scope.id,
        name,
        ciphertext,
        iv,
        cipher.getAuthTag(),
        createdBy,
        now,
        now,
      ) as Omit<SecretMetadata, "scope" | "name">;
    return { ...record, scope, name };
  }

  /** Deletes a single stored secret in `scope`. Returns true when a row was removed. */
  deleteSecret(scope: SecretScope, name: string): boolean {
    if ((scope.kind === "household" ? scope.id !== "" : !scope.id.trim()) || !name.trim())
      throw new InvalidInput("A secret requires a scope and name.");
    return (
      Number(
        this.db
          .prepare("DELETE FROM bot_secrets WHERE scope_kind=? AND scope_id=? AND name=?")
          .run(scope.kind, scope.id, name).changes,
      ) > 0
    );
  }

  /** Inspect key precedence across assistants without decrypting another member's secrets. */
  scopesForName(name: string): SecretScope[] {
    return this.db
      .prepare("SELECT scope_kind AS kind, scope_id AS id FROM bot_secrets WHERE name=?")
      .all(name) as SecretScope[];
  }

  /** Returns metadata (never plaintext value) for a single secret by canonical row ID. */
  getSecretById(id: string): SecretMetadata | undefined {
    const trimmed = id.trim();
    if (!trimmed) throw new InvalidInput("A secret identifier is required.");
    const row = this.db
      .prepare(
        "SELECT id,scope_kind AS scopeKind,scope_id AS scopeId,name,created_by AS createdBy,created_at AS createdAt,updated_at AS updatedAt FROM bot_secrets WHERE id=?",
      )
      .get(trimmed) as
      | {
          id: string;
          scopeKind: SecretScope["kind"];
          scopeId: string;
          name: string;
          createdBy: string;
          createdAt: number;
          updatedAt: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      scope: { kind: row.scopeKind, id: row.scopeId },
      name: row.name,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * Deletes a single secret by canonical row `id`, only when its `(scope_kind, scope_id)` is in
   * `allowedScopes` (and, when given, its `name` matches `expectedName`). Returns true when a row
   * was removed.
   */
  deleteSecretById(
    id: string,
    allowedScopes: readonly SecretScope[],
    expectedName?: string,
  ): boolean {
    const trimmed = id.trim();
    if (!trimmed) throw new InvalidInput("A secret identifier is required.");
    if (!allowedScopes.length) return false;
    for (const scope of allowedScopes) {
      if (scope.kind === "household" ? scope.id !== "" : !scope.id.trim())
        throw new InvalidInput("A secret scope requires an identifier.");
    }
    const existing = this.getSecretById(trimmed);
    if (!existing) return false;
    if (expectedName !== undefined && existing.name !== expectedName) return false;
    const allowed = allowedScopes.some(
      (scope) => scope.kind === existing.scope.kind && scope.id === existing.scope.id,
    );
    if (!allowed) return false;
    return (
      Number(
        this.db
          .prepare("DELETE FROM bot_secrets WHERE id=? AND scope_kind=? AND scope_id=? AND name=?")
          .run(trimmed, existing.scope.kind, existing.scope.id, existing.name).changes,
      ) > 0
    );
  }

  /** Lists and decrypts secrets belonging directly to `scope`, optionally filtered by a name prefix. */
  listScopeSecrets(
    scope: SecretScope,
    prefix?: string,
  ): { id: string; name: string; value: string; createdAt: number; updatedAt: number }[] {
    if (scope.kind === "household" ? scope.id !== "" : !scope.id.trim())
      throw new InvalidInput("A secret scope requires an identifier.");
    const rows = this.db
      .prepare(
        "SELECT id,name,ciphertext,iv,tag,created_at AS createdAt,updated_at AS updatedAt FROM bot_secrets WHERE scope_kind=? AND scope_id=? ORDER BY created_at,name",
      )
      .all(scope.kind, scope.id) as (SecretRow & {
      id: string;
      name: string;
      createdAt: number;
      updatedAt: number;
    })[];
    const result: {
      id: string;
      name: string;
      value: string;
      createdAt: number;
      updatedAt: number;
    }[] = [];
    for (const row of rows) {
      if (prefix !== undefined && !row.name.startsWith(prefix)) continue;
      result.push({
        id: row.id,
        name: row.name,
        value: this.decrypt(row, scope, row.name),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }
    return result;
  }

  private decrypt(row: SecretRow, scope: SecretScope, name: string): string {
    const decipher = createDecipheriv("aes-256-gcm", this.key, row.iv, { authTagLength: 16 });
    decipher.setAAD(associatedData(scope, name));
    decipher.setAuthTag(row.tag);
    return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
  }

  async getSecret(
    bot: SecretBotContext,
    name: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (isReservedSecretName(name)) return undefined;
    for (const scope of visibleScopes(bot)) {
      signal?.throwIfAborted();
      const row = this.db
        .prepare(
          "SELECT ciphertext,iv,tag FROM bot_secrets WHERE scope_kind=? AND scope_id=? AND name=?",
        )
        .get(scope.kind, scope.id, name) as SecretRow | undefined;
      const value = row
        ? this.decrypt(row, scope, name)
        : await this.headnetVault?.getSecret(name, scope);
      signal?.throwIfAborted();
      if (value === undefined) continue;
      const known = this.returnedValues.get(bot.botId) ?? new Set<string>();
      known.add(value);
      this.returnedValues.set(bot.botId, known);
      return value;
    }
  }

  hasHeadnetVault(): boolean {
    return Boolean(this.headnetVault);
  }

  async listHeadnetScopeSecrets(scope: SecretScope, signal?: AbortSignal): Promise<string[]> {
    if (!this.headnetVault) return [];
    signal?.throwIfAborted();
    const names = await this.headnetVault.listSecrets(scope);
    return names.filter((name) => !isReservedSecretName(name));
  }

  async listSecrets(bot: SecretBotContext, signal?: AbortSignal): Promise<string[]> {
    const names = new Set<string>();
    for (const scope of visibleScopes(bot)) {
      signal?.throwIfAborted();
      const rows = this.db
        .prepare("SELECT name FROM bot_secrets WHERE scope_kind=? AND scope_id=?")
        .all(scope.kind, scope.id) as { name: string }[];
      for (const { name } of rows) if (!isReservedSecretName(name)) names.add(name);
      for (const name of (await this.headnetVault?.listSecrets(scope)) ?? [])
        if (!isReservedSecretName(name)) names.add(name);
    }
    signal?.throwIfAborted();
    return [...names].sort();
  }

  private secretLiteralsForBot(botId: string): string[] {
    const bot = this.db
      .prepare(
        "SELECT owner_id AS ownerId, shared FROM managed_bots WHERE id=? AND archived_at IS NULL",
      )
      .get(botId) as { ownerId: string; shared: number } | undefined;
    const known = new Set(this.returnedValues.get(botId));
    for (const scope of visibleScopes({
      botId,
      ownerId: bot?.ownerId,
      shared: bot?.shared !== 0,
    })) {
      const rows = this.db
        .prepare("SELECT name,ciphertext,iv,tag FROM bot_secrets WHERE scope_kind=? AND scope_id=?")
        .all(scope.kind, scope.id) as (SecretRow & { name: string })[];
      for (const row of rows) {
        const decrypted = this.decrypt(row, scope, row.name);
        for (const value of extractNestedSecretValues(row.name, decrypted)) known.add(value);
      }
    }
    // A harness may put a tool result in JSON before emitting it as log text.
    const values = [...known].filter((value) => value.length >= 6);
    return values.flatMap((value) => {
      const escaped = JSON.stringify(value).slice(1, -1);
      return escaped === value ? [value] : [value, escaped];
    });
  }

  private redactWithRanges(
    rawText: string,
    literals: readonly string[],
    withholdPartialPrefix: boolean,
  ): string {
    if (!rawText || !literals.length) return rawText;
    let holdBackStart = rawText.length;
    if (withholdPartialPrefix) {
      for (const secret of literals) {
        const maxPrefix = Math.min(secret.length - 1, rawText.length);
        for (let len = maxPrefix; len >= 1; len--) {
          if (rawText.endsWith(secret.slice(0, len))) {
            holdBackStart = Math.min(holdBackStart, rawText.length - len);
            break;
          }
        }
      }
      if (holdBackStart === 0) return "";
    }
    const ranges: [number, number][] = [];
    for (const secret of literals) {
      let from = 0;
      while (from < holdBackStart) {
        const idx = rawText.indexOf(secret, from);
        if (idx === -1 || idx >= holdBackStart) break;
        ranges.push([idx, Math.min(idx + secret.length, holdBackStart)]);
        from = idx + 1;
      }
    }
    if (!ranges.length) return rawText.slice(0, holdBackStart);
    ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: [number, number][] = [];
    for (const range of ranges) {
      const prev = merged.at(-1);
      if (prev && range[0] <= prev[1]) {
        prev[1] = Math.max(prev[1], range[1]);
      } else {
        merged.push([range[0], range[1]]);
      }
    }
    let out = "";
    let cursor = 0;
    for (const [start, end] of merged) {
      out += rawText.slice(cursor, start);
      out += "[REDACTED]";
      cursor = end;
    }
    out += rawText.slice(cursor, holdBackStart);
    return out;
  }

  /** Redact before publishing tool activity or persisting a bot's transcript. */
  redactForBot(botId: string, text: string): string {
    if (!text) return text;
    return this.redactWithRanges(text, this.secretLiteralsForBot(botId), false);
  }

  /** One active turn owns one set of plaintext literals, shared by its text and reasoning. */
  streamRedactor(botId: string): (rawText: string) => string {
    // total_changes covers this connection, including ownership changes, retention deletes and
    // writes through other repositories. data_version covers commits from other connections.
    // Read both before loading literals so a concurrent write can only cause an extra refresh.
    const version = this.db.prepare(
      "SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version",
    );
    let cached:
      | { writes: number; external: number; returned: number; literals: string[] }
      | undefined;
    return (rawText) => {
      if (!rawText) return rawText;
      // Never retain a snapshot of uncommitted secrets. A rollback need not advance either counter.
      if (this.db.isTransaction) return this.redactStreamForBot(botId, rawText);
      const { writes, external } = version.get() as { writes: number; external: number };
      // The set is append-only, including values obtained from Headnet without a SQLite write.
      const returned = this.returnedValues.get(botId)?.size ?? 0;
      if (
        !cached ||
        cached.writes !== writes ||
        cached.external !== external ||
        cached.returned !== returned
      ) {
        cached = { writes, external, returned, literals: this.secretLiteralsForBot(botId) };
      }
      return this.redactWithRanges(rawText, cached.literals, true);
    };
  }

  /**
   * Redacts a live streaming buffer against the raw text and holds back any trailing suffix
   * that is a strict prefix of a known secret for `botId`. Computing both complete matches and
   * trailing partial-prefix boundaries directly against `rawText` ensures shorter secrets inside
   * a longer partial match can never reveal the tail of the longer secret.
   */
  redactStreamForBot(botId: string, rawText: string): string {
    if (!rawText) return rawText;
    return this.redactWithRanges(rawText, this.secretLiteralsForBot(botId), true);
  }
}
