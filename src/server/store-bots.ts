import { assistantNotFoundMessage, Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import { CREDENTIAL_HEALTH_STATES, CREDENTIAL_SOURCES, HARNESS_KINDS } from "../shared/harness.js";
import type { CredentialRecord, HarnessKind, ManagedBotRecord } from "../shared/harness.js";
import { assertCredentialConfiguration, assertCredentialPolicy } from "./credential-policy.js";
import type { RoutingSettings } from "../shared/provider-accounts.js";
import type { StoreDatabase } from "./store-database.js";

type RecordInput<T extends { createdAt: number; updatedAt: number }> = Omit<
  T,
  "createdAt" | "updatedAt"
> &
  Partial<Pick<T, "createdAt" | "updatedAt">>;

const botColumns = `fallbacks,id,name,description,instructions,harness,model,provider,reasoning,speed,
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
  "fallbacks" | "shared" | "enabledTools" | "enabledSkills" | "enabledMcpServers" | "archivedAt"
> & {
  fallbacks: string | null;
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
  const {
    fallbacks,
    shared,
    enabledTools,
    enabledSkills,
    enabledMcpServers,
    archivedAt,
    ...fields
  } = row;
  return {
    ...fields,
    shared: shared === 1,
    ...(fallbacks === null
      ? {}
      : { fallbacks: JSON.parse(fallbacks) as NonNullable<ManagedBotRecord["fallbacks"]> }),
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

  routing(): RoutingSettings {
    const row = this.db
      .prepare("SELECT images,fallbacks FROM household_routing WHERE id=1")
      .get() as { images: RoutingSettings["images"]; fallbacks: string | null } | undefined;
    return {
      images: row?.images ?? "prefer_native",
      fallbacks: row?.fallbacks
        ? (JSON.parse(row.fallbacks) as RoutingSettings["fallbacks"])
        : null,
    };
  }

  setRouting({ images, fallbacks }: RoutingSettings): void {
    this.db
      .prepare("INSERT OR REPLACE INTO household_routing(id,images,fallbacks) VALUES(1,?,?)")
      .run(images, fallbacks ? JSON.stringify(fallbacks) : null);
  }

  assertNotHouseholdFallback(id: string): void {
    if (this.routing().fallbacks?.some((target) => target.credentialId === id))
      throw new Conflict("Remove this account from household fallbacks before deleting it.");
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
    return this.database.transaction(() => {
      if (!HARNESS_KINDS.includes(bot.harness))
        throw new InvalidInput("Choose a supported harness.");
      const normalized = bot.shared && bot.ownerId ? { ...bot, ownerId: "" } : bot;
      if (normalized.credentialId === null) {
        if (normalized.archivedAt == null)
          throw new InvalidInput("Choose a credential for this native harness.");
      } else {
        const credential = this.getCredential(normalized.credentialId);
        if (!credential) throw new InvalidInput("Choose a credential that still exists.");
        assertCredentialPolicy(normalized, credential);
      }

      // A routine's permission to act unattended was given for the people the assistant then
      // belonged to, and for the logins it could then reach. Whoever takes it over decides again.
      this.db
        .prepare(
          `UPDATE native_routines SET unattended_actions=0,revision=revision+1 WHERE bot_id=? AND unattended_actions=1 AND EXISTS(
             SELECT 1 FROM managed_bots WHERE id=?
             AND (shared<>? OR (shared=0 AND owner_id<>?)))`,
        )
        .run(normalized.id, normalized.id, Number(normalized.shared), normalized.ownerId);

      const now = Date.now();
      const row = this.db
        .prepare(
          `INSERT INTO managed_bots(
            id,name,description,instructions,harness,model,provider,reasoning,speed,owner_id,
            owner_os_user,shared,credential_id,enabled_tools,enabled_skills,enabled_mcp_servers,
            created_at,updated_at,archived_at,fallbacks
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            name=excluded.name,description=excluded.description,instructions=excluded.instructions,
            harness=excluded.harness,model=excluded.model,provider=excluded.provider,reasoning=excluded.reasoning,
            speed=excluded.speed,owner_id=excluded.owner_id,owner_os_user=excluded.owner_os_user,
            fallbacks=excluded.fallbacks,shared=excluded.shared,credential_id=excluded.credential_id,enabled_tools=excluded.enabled_tools,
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
          normalized.fallbacks ? JSON.stringify(normalized.fallbacks) : null,
        ) as BotRow;
      return readBot(row);
    });
  }

  deleteManagedBot(id: string): boolean {
    return this.db.prepare("DELETE FROM managed_bots WHERE id=?").run(id).changes === 1;
  }

  pendingDeletionGeneration(id: string): string | undefined {
    const row = this.db
      .prepare("SELECT generation FROM bot_deletions WHERE id=? AND files_cleaned_at IS NULL")
      .get(id) as { generation: string } | undefined;
    return row?.generation;
  }

  hasPendingDeletion(id: string): boolean {
    return this.pendingDeletionGeneration(id) !== undefined;
  }

  listPendingDeletions(): { id: string; generation: string; startedAt: number }[] {
    return this.db
      .prepare(
        "SELECT id,generation,started_at AS startedAt FROM bot_deletions WHERE files_cleaned_at IS NULL ORDER BY started_at,id",
      )
      .all() as { id: string; generation: string; startedAt: number }[];
  }

  recordPendingDeletion(id: string, generation: string, startedAt = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO bot_deletions(id,generation,started_at,files_cleaned_at) VALUES(?,?,?,NULL)
         ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,started_at=excluded.started_at,files_cleaned_at=NULL`,
      )
      .run(id, generation, startedAt);
  }

  clearPendingDeletion(id: string): void {
    this.db.prepare("DELETE FROM bot_deletions WHERE id=?").run(id);
  }

  setBotHarness(
    id: string,
    harness: HarnessKind,
    model: string,
    now = Date.now(),
  ): ManagedBotRecord {
    return this.database.transaction(() => {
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

  /** What each harness last answered to its availability probe, as `saveHarnessProbes` wrote it. */
  harnessProbes(): string | undefined {
    const row = this.db.prepare("SELECT value FROM metadata WHERE key='harness_probes'").get() as
      | { value: string }
      | undefined;
    return row?.value;
  }

  saveHarnessProbes(value: string): void {
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES('harness_probes',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(value);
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
    return this.database.transaction(() => {
      assertCredentialConfiguration(credential);
      const liveBots = this.db
        .prepare(
          `SELECT harness,owner_id AS ownerId,owner_os_user AS ownerOsUser,shared
           FROM managed_bots WHERE credential_id=? AND archived_at IS NULL`,
        )
        .all(credential.id) as Pick<BotRow, "harness" | "ownerId" | "ownerOsUser" | "shared">[];
      for (const bot of liveBots)
        assertCredentialPolicy({ ...bot, shared: bot.shared === 1 }, credential);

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
      if (row.lastState === "connected") this.closeCredentialIncident(row.id);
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
    if (row?.lastState === "connected") this.closeCredentialIncident(id);
    return row && readCredential(row);
  }

  /** Starts a sign-out incident. False when one is already open, so the person has been told. */
  openCredentialIncident(id: string, since: number): boolean {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO credential_incidents(credential_id,since) VALUES(?,?)")
        .run(id, since).changes > 0
    );
  }

  private closeCredentialIncident(id: string): void {
    this.db.prepare("DELETE FROM credential_incidents WHERE credential_id=?").run(id);
  }

  /** Live (unarchived) bots that reference a credential. */
  botsUsingCredential(id: string): ManagedBotRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${botColumns} FROM managed_bots WHERE archived_at IS NULL AND
          (credential_id=? OR EXISTS (SELECT 1 FROM json_each(managed_bots.fallbacks)
          WHERE json_extract(value,'$.credentialId')=?)) ORDER BY created_at,id`,
        )
        .all(id, id) as BotRow[]
    ).map(readBot);
  }

  deleteCredential(id: string): boolean {
    return this.database.transaction(() => {
      this.assertNotHouseholdFallback(id);
      if (this.botsUsingCredential(id).length)
        throw new Conflict("Change the credential on bots that use this one before deleting it.");
      this.db.prepare("DELETE FROM credential_logins WHERE credential_id=?").run(id);
      this.closeCredentialIncident(id);
      return this.db.prepare("DELETE FROM bot_credentials WHERE id=?").run(id).changes === 1;
    });
  }

  /** The Unix account that holds this CLI sign-in, when it was made in one. */
  loginAccount(credentialId: string): string | undefined {
    const row = this.db
      .prepare("SELECT os_user AS osUser FROM credential_logins WHERE credential_id=?")
      .get(credentialId) as { osUser: string } | undefined;
    return row?.osUser;
  }

  setLoginAccount(credentialId: string, osUser: string): void {
    this.db
      .prepare(
        `INSERT INTO credential_logins(credential_id,os_user) VALUES(?,?)
         ON CONFLICT(credential_id) DO UPDATE SET os_user=excluded.os_user`,
      )
      .run(credentialId, osUser);
  }
}
