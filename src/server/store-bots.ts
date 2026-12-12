import { assistantNotFoundMessage, Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import { CREDENTIAL_HEALTH_STATES, CREDENTIAL_SOURCES, HARNESS_KINDS } from "../shared/harness.js";
import type { CredentialRecord, HarnessKind, ManagedBotRecord } from "../shared/harness.js";
import { assertCredentialConfiguration, assertCredentialPolicy } from "./credential-policy.js";
import type { StoreDatabase } from "./store-database.js";

type RecordInput<T extends { createdAt: number; updatedAt: number }> = Omit<
  T,
  "createdAt" | "updatedAt"
> &
  Partial<Pick<T, "createdAt" | "updatedAt">>;

const botColumns = `id,name,description,instructions,harness,model,provider,reasoning,speed,
  owner_id AS ownerId,owner_os_user AS ownerOsUser,shared,credential_id AS credentialId,
  enabled_tools AS enabledTools,enabled_skills AS enabledSkills,enabled_mcp_servers AS enabledMcpServers,
  created_at AS createdAt,updated_at AS updatedAt,archived_at AS archivedAt`;
const credentialColumns = `id,label,vendor,kind,owner_id AS ownerId,allowed_harnesses AS allowedHarnesses,
  env_var AS envVar,os_user AS osUser,source,use_host_home AS useHostHome,key_hint AS keyHint,
  account_label AS accountLabel,last_state AS lastState,last_detail AS lastDetail,checked_at AS checkedAt,
  created_at AS createdAt,updated_at AS updatedAt`;
/** Optional columns a previous release never writes; each reads back only when set. */
const optionalCredentialFields = [
  "ownerId",
  "envVar",
  "osUser",
  "keyHint",
  "accountLabel",
  "lastDetail",
  "checkedAt",
] as const;

type BotRow = Omit<
  ManagedBotRecord,
  "shared" | "enabledTools" | "enabledSkills" | "enabledMcpServers" | "archivedAt"
> & {
  shared: number;
  enabledTools: string;
  enabledSkills: string;
  enabledMcpServers: string;
  archivedAt: number | null;
};
export type RosterBot = Pick<
  ManagedBotRecord,
  "id" | "name" | "description" | "harness" | "model" | "provider" | "ownerId" | "shared"
>;
type CredentialRow = Omit<
  CredentialRecord,
  | (typeof optionalCredentialFields)[number]
  | "allowedHarnesses"
  | "source"
  | "useHostHome"
  | "lastState"
> & {
  [K in (typeof optionalCredentialFields)[number]]: NonNullable<CredentialRecord[K]> | null;
} & {
  allowedHarnesses: string;
  source: string | null;
  useHostHome: number | null;
  lastState: string | null;
};

function readBot(row: BotRow): ManagedBotRecord {
  const { shared, enabledTools, enabledSkills, enabledMcpServers, archivedAt, ...fields } = row;
  return {
    ...fields,
    shared: shared === 1,
    enabledTools: JSON.parse(enabledTools) as string[],
    enabledSkills: JSON.parse(enabledSkills) as string[],
    enabledMcpServers: JSON.parse(enabledMcpServers) as string[],
    ...(archivedAt === null ? {} : { archivedAt }),
  };
}

function readCredential(row: CredentialRow): CredentialRecord {
  const { allowedHarnesses, source, useHostHome, lastState, ...fields } = row;
  const record: CredentialRecord = {
    id: fields.id,
    label: fields.label,
    vendor: fields.vendor,
    kind: fields.kind,
    allowedHarnesses: JSON.parse(allowedHarnesses) as CredentialRecord["allowedHarnesses"],
    createdAt: fields.createdAt,
    updatedAt: fields.updatedAt,
  };
  for (const field of optionalCredentialFields) {
    const value = fields[field];
    if (value !== null) Object.assign(record, { [field]: value });
  }
  // An unknown value, as from a newer release after a rollback, reads as unset: consumers then
  // derive the source from `kind` and `envVar` through credentialSourceOf.
  const known = CREDENTIAL_SOURCES.find((entry) => entry === source);
  if (known) record.source = known;
  if (useHostHome !== null) record.useHostHome = useHostHome === 1;
  const state = CREDENTIAL_HEALTH_STATES.find((entry) => entry === lastState);
  if (state) record.lastState = state;
  return record;
}

/** Bot configuration and references to credentials configured on the host. */
export class ManagedBotRepository {
  constructor(private readonly database: StoreDatabase) {}

  private get db() {
    return this.database.db;
  }

  // Read and validate against one locked snapshot, including when a caller already holds a write transaction.
  private write<T>(operation: () => T): T {
    return this.db.isTransaction ? operation() : this.database.transaction(operation);
  }

  listManagedBots(): ManagedBotRecord[] {
    return (
      this.db
        .prepare(`SELECT ${botColumns} FROM managed_bots ORDER BY created_at,id`)
        .all() as BotRow[]
    ).map(readBot);
  }

  /** The runtime snapshot needs neither instruction text nor the JSON configuration arrays. */
  listRosterBots(): RosterBot[] {
    const rows = this.db
      .prepare(
        `SELECT id,name,description,harness,model,provider,owner_id AS ownerId,shared
         FROM managed_bots WHERE archived_at IS NULL ORDER BY created_at,id`,
      )
      .all() as (Omit<RosterBot, "shared"> & { shared: number })[];
    return rows.map((row) => ({ ...row, shared: row.shared === 1 }));
  }

  getManagedBot(id: string): ManagedBotRecord | undefined {
    const row = this.db.prepare(`SELECT ${botColumns} FROM managed_bots WHERE id=?`).get(id) as
      | BotRow
      | undefined;
    return row && readBot(row);
  }

  upsertManagedBot(bot: RecordInput<ManagedBotRecord>): ManagedBotRecord {
    return this.write(() => {
      if (!HARNESS_KINDS.includes(bot.harness))
        throw new InvalidInput("Choose a supported harness.");
      const normalized = bot.shared && bot.ownerId ? { ...bot, ownerId: "" } : bot;
      if (normalized.credentialId === null) {
        if (normalized.archivedAt == null)
          throw new InvalidInput("Choose a credential for this native harness.");
      } else {
        const credential = this.getCredential(normalized.credentialId);
        if (!credential) throw new InvalidInput("Choose a credential that still exists.");
        assertCredentialPolicy(normalized, credential, { kind: "configure" });
      }

      const now = Date.now();
      const row = this.db
        .prepare(
          `INSERT INTO managed_bots(
            id,name,description,instructions,harness,model,provider,reasoning,speed,owner_id,
            owner_os_user,shared,credential_id,enabled_tools,enabled_skills,enabled_mcp_servers,
            created_at,updated_at,archived_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            name=excluded.name,description=excluded.description,instructions=excluded.instructions,
            harness=excluded.harness,model=excluded.model,provider=excluded.provider,reasoning=excluded.reasoning,
            speed=excluded.speed,owner_id=excluded.owner_id,owner_os_user=excluded.owner_os_user,
            shared=excluded.shared,credential_id=excluded.credential_id,enabled_tools=excluded.enabled_tools,
            enabled_skills=excluded.enabled_skills,enabled_mcp_servers=excluded.enabled_mcp_servers,
            updated_at=excluded.updated_at,archived_at=excluded.archived_at
          RETURNING ${botColumns}`,
        )
        .get(
          normalized.id,
          normalized.name,
          normalized.description,
          normalized.instructions,
          normalized.harness,
          normalized.model,
          normalized.provider,
          normalized.reasoning,
          normalized.speed,
          normalized.ownerId,
          normalized.ownerOsUser,
          Number(normalized.shared),
          normalized.credentialId,
          JSON.stringify(normalized.enabledTools),
          JSON.stringify(normalized.enabledSkills),
          JSON.stringify(normalized.enabledMcpServers),
          normalized.createdAt ?? now,
          normalized.updatedAt ?? now,
          normalized.archivedAt ?? null,
        ) as BotRow;
      return readBot(row);
    });
  }

  deleteManagedBot(id: string): boolean {
    return this.db.prepare("DELETE FROM managed_bots WHERE id=?").run(id).changes === 1;
  }

  setBotHarness(
    id: string,
    harness: HarnessKind,
    model: string,
    now = Date.now(),
  ): ManagedBotRecord {
    return this.write(() => {
      const bot = this.getManagedBot(id);
      if (!bot) throw new NotFound(assistantNotFoundMessage, "assistant_not_found");
      return this.upsertManagedBot({
        ...bot,
        harness,
        model,
        updatedAt: now,
      });
    });
  }

  listCredentials(): CredentialRecord[] {
    return (
      this.db
        .prepare(`SELECT ${credentialColumns} FROM bot_credentials ORDER BY created_at,id`)
        .all() as CredentialRow[]
    ).map(readCredential);
  }

  getCredential(id: string): CredentialRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${credentialColumns} FROM bot_credentials WHERE id=?`)
      .get(id) as CredentialRow | undefined;
    return row && readCredential(row);
  }

  upsertCredential(credential: RecordInput<CredentialRecord>): CredentialRecord {
    return this.write(() => {
      assertCredentialConfiguration(credential);
      const liveBots = this.db
        .prepare(
          `SELECT harness,owner_id AS ownerId,owner_os_user AS ownerOsUser,shared
           FROM managed_bots WHERE credential_id=? AND archived_at IS NULL`,
        )
        .all(credential.id) as Pick<BotRow, "harness" | "ownerId" | "ownerOsUser" | "shared">[];
      for (const bot of liveBots)
        assertCredentialPolicy({ ...bot, shared: bot.shared === 1 }, credential, {
          kind: "configure",
        });

      const now = Date.now();
      const row = this.db
        .prepare(
          `INSERT INTO bot_credentials(
            id,label,vendor,kind,owner_id,allowed_harnesses,env_var,os_user,source,use_host_home,
            key_hint,account_label,last_state,last_detail,checked_at,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            label=excluded.label,vendor=excluded.vendor,kind=excluded.kind,owner_id=excluded.owner_id,
            allowed_harnesses=excluded.allowed_harnesses,env_var=excluded.env_var,os_user=excluded.os_user,
            source=excluded.source,use_host_home=excluded.use_host_home,key_hint=excluded.key_hint,
            account_label=excluded.account_label,last_state=excluded.last_state,
            last_detail=excluded.last_detail,checked_at=excluded.checked_at,updated_at=excluded.updated_at
          RETURNING ${credentialColumns}`,
        )
        .get(
          credential.id,
          credential.label,
          credential.vendor,
          credential.kind,
          credential.ownerId ?? null,
          JSON.stringify(credential.allowedHarnesses),
          credential.envVar ?? null,
          credential.osUser ?? null,
          credential.source ?? null,
          credential.useHostHome === undefined ? null : Number(credential.useHostHome),
          credential.keyHint ?? null,
          credential.accountLabel ?? null,
          credential.lastState ?? null,
          credential.lastDetail ?? null,
          credential.checkedAt ?? null,
          credential.createdAt ?? now,
          credential.updatedAt ?? now,
        ) as CredentialRow;
      return readCredential(row);
    });
  }

  /** Records a health check without touching configuration or the bots that use the credential. */
  recordCredentialHealth(
    id: string,
    health: Pick<CredentialRecord, "lastState" | "lastDetail" | "accountLabel">,
    checkedAt = Date.now(),
  ): CredentialRecord | undefined {
    const row = this.db
      .prepare(
        `UPDATE bot_credentials SET last_state=?,last_detail=?,account_label=COALESCE(?,account_label),checked_at=?
         WHERE id=? RETURNING ${credentialColumns}`,
      )
      .get(
        health.lastState ?? null,
        health.lastDetail ?? null,
        health.accountLabel ?? null,
        checkedAt,
        id,
      ) as CredentialRow | undefined;
    return row && readCredential(row);
  }

  /** Live (unarchived) bots that reference a credential. */
  botsUsingCredential(id: string): ManagedBotRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${botColumns} FROM managed_bots WHERE credential_id=? AND archived_at IS NULL ORDER BY created_at,id`,
        )
        .all(id) as BotRow[]
    ).map(readBot);
  }

  deleteCredential(id: string): boolean {
    return this.write(() => {
      const inUse = this.db
        .prepare("SELECT 1 FROM managed_bots WHERE credential_id=? AND archived_at IS NULL LIMIT 1")
        .get(id);
      if (inUse)
        throw new Conflict("Change the credential on bots that use this one before deleting it.");
      return this.db.prepare("DELETE FROM bot_credentials WHERE id=?").run(id).changes === 1;
    });
  }
}
