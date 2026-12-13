import type { DatabaseSync } from "node:sqlite";
import { StoreDatabase } from "./store-database.js";
import { AccountRepository } from "./store-accounts.js";
import { DeviceRepository } from "./store-devices.js";
import { PersonalRepository } from "./store-personal.js";
import { DraftRepository } from "./store-drafts.js";
import { PresentationRepository } from "./store-presentation.js";
import { SubmissionRepository } from "./store-submissions.js";
import { QueueRepository } from "./store-queue.js";
import { RoutineRepository } from "./store-routines.js";
import { NotificationRepository } from "./store-notifications.js";
import { EventRepository } from "./store-events.js";
import { RetentionRepository } from "./store-retention.js";
import { CheckInRepository } from "./store-check-ins.js";
import { MacRepository } from "./store-macs.js";
import { FileKeyRepository } from "./store-files.js";
import { ManagedBotRepository } from "./store-bots.js";
import { TranscriptRepository } from "./store-transcripts.js";
import { ReviewRepository } from "./store-reviews.js";
import { SecretRepository, type HeadnetVaultClient } from "./store-secrets.js";
import { MemorySkillsRepository } from "./store-memory.js";
import { NativeRoutineRepository } from "./store-native-routines.js";
import { NativeGroupRepository } from "./group-coordinator.js";
import { TaskRepository } from "./store-tasks.js";
import { ConfirmationRepository } from "./store-confirmations.js";
import { ChannelRepository } from "./store-channels.js";
import { SessionStateRepository } from "./store-sessions.js";
import { UsageRepository } from "./store-usage.js";

export { schemaVersion } from "./store-database.js";
export type {
  CoveredRun,
  LiveActivityRegistration,
  LiveActivityStartRegistration,
} from "./store-devices.js";
export type { RejectionReason } from "./store-submissions.js";
export type { FileReferenceUpgrade } from "./store-files.js";
export type { TurnUsageRecord, UsageSummary as TurnUsageSummary } from "./store-usage.js";
export { maxDeliveryAttempts, presenceTtl, type ChatPresence } from "./store-notifications.js";

/**
 * The app database: one SQLite connection shared by a repository per area. Each repository
 * owns its tables' SQL; one that needs another area's rule takes that repository as a
 * collaborator, so cross-area work stays inside one transaction and one set of in-memory
 * versions. Callers access repositories directly (`store.accounts`, `store.presentations`, etc.).
 */
export class Store {
  private readonly database: StoreDatabase;
  readonly db: DatabaseSync;
  readonly accounts: AccountRepository;
  readonly devices: DeviceRepository;
  readonly personalState: PersonalRepository;
  readonly drafts: DraftRepository;
  readonly presentations: PresentationRepository;
  readonly submissions: SubmissionRepository;
  readonly queue: QueueRepository;
  readonly routines: RoutineRepository;
  readonly notifications: NotificationRepository;
  readonly events: EventRepository;
  readonly retention: RetentionRepository;
  readonly checkIns: CheckInRepository;
  readonly macs: MacRepository;
  readonly files: FileKeyRepository;
  readonly managedBots: ManagedBotRepository;
  readonly transcripts: TranscriptRepository;
  readonly reviews: ReviewRepository;
  readonly memory: MemorySkillsRepository;
  readonly nativeRoutines: NativeRoutineRepository;
  readonly nativeGroups: NativeGroupRepository;
  readonly tasks: TaskRepository;
  readonly confirmations: ConfirmationRepository;
  readonly channels: ChannelRepository;
  readonly sessions: SessionStateRepository;
  readonly usage: UsageRepository;
  private secretRepository?: SecretRepository;
  private readonly headnetVault?: HeadnetVaultClient;
  constructor(path: string, options: { headnetVault?: HeadnetVaultClient } = {}) {
    this.headnetVault = options.headnetVault;
    this.database = new StoreDatabase(path);
    this.db = this.database.db;
    this.accounts = new AccountRepository(this.database);
    this.accounts.ensureFormSecret();
    this.files = new FileKeyRepository(this.database);
    this.files.ensureFileKey();
    this.devices = new DeviceRepository(this.database, this.accounts);
    this.personalState = new PersonalRepository(this.database);
    this.drafts = new DraftRepository(this.database);
    this.presentations = new PresentationRepository(this.database);
    this.submissions = new SubmissionRepository(this.database, this.drafts);
    this.queue = new QueueRepository(this.database);
    this.routines = new RoutineRepository(this.database);
    this.checkIns = new CheckInRepository(this.database);
    this.notifications = new NotificationRepository(this.database, {
      accounts: this.accounts,
      personal: this.personalState,
      presentation: this.presentations,
      routines: this.routines,
      submissions: this.submissions,
    });
    this.events = new EventRepository(
      this.database,
      this.notifications,
      this.presentations,
      this.checkIns,
    );
    this.reviews = new ReviewRepository(this.database);
    this.transcripts = new TranscriptRepository(this.database, this.reviews);
    this.memory = new MemorySkillsRepository(this.database);
    this.nativeRoutines = new NativeRoutineRepository(this.database);
    this.confirmations = new ConfirmationRepository(this.database);
    this.retention = new RetentionRepository(
      this.database,
      this.accounts,
      this.personalState,
      this.queue,
      this.transcripts,
      this.checkIns,
      this.memory,
      this.nativeRoutines,
      this.confirmations,
    );
    this.macs = new MacRepository(this.database);
    this.managedBots = new ManagedBotRepository(this.database);
    this.nativeGroups = new NativeGroupRepository(this.database, this.managedBots);
    this.tasks = new TaskRepository(this.database);
    this.channels = new ChannelRepository(this.database);
    this.sessions = new SessionStateRepository(this.database);
    this.usage = new UsageRepository(this.database);
  }
  /**
   * The mini-vault. Opened on first use, because opening it derives the vault key from WILDBOTS_VAULT_KEY or
   * saves a new one, and a database nothing asks for a secret should never gain a key.
   */
  get secrets(): SecretRepository {
    return (this.secretRepository ??= new SecretRepository(this.database, {
      ...(this.headnetVault ? { headnetVault: this.headnetVault } : {}),
    }));
  }
  close() {
    this.database.close();
  }
  /** Lightweight liveness check for health probes. */
  ping() {
    this.database.db.prepare("SELECT 1").get();
  }
  transaction<T>(fn: () => T): T {
    return this.database.transaction(fn);
  }
  /** Advances whenever an assistant's sharing or owner changes, so a request can tell it changed meanwhile. */
  get privacyVersion() {
    return this.presentations.privacyVersion;
  }
  /** Assistant display names for notification titles, refreshed by the background worker. */
  get botNames() {
    return this.notifications.botNames;
  }
  set botNames(names: Map<string, string>) {
    this.notifications.botNames = names;
  }
  forgetBot(botId: string) {
    this.retention.forgetBot(botId);
    // Its sharing record is gone, so open streams must rebuild what they hide.
    this.presentations.noteRemoved();
  }
}
