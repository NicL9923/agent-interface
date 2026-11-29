import type { CredentialHealthState, CredentialSource } from "./harness.js";
import type { ActionConfirmation } from "./confirmations.js";
import type { TopicChannel } from "./channels.js";
import type { AutomationRequester } from "./automation.js";
import type { ExperienceRequester } from "./experience.js";
import type {
  IntegrationRequest,
  IntegrationCatalog,
  IntegrationConnection,
  IntegrationFlow,
  ConnectionRequestSettle,
  ConnectionRequestResult,
  ConnectionRequest,
} from "./integrations.js";
import type {
  ComputerRequest,
  ComputerStatus,
  ComputerAttachment,
  ComputerHandoff,
  TerminalRequest,
} from "./computer.js";
import type { SecureRequest, VaultRequest, VaultResponse } from "./vault.js";
import type { GroupRequest, GroupResponse, RoutineOutput, RoutineResult } from "./collaboration.js";
import type { TalkSession, TalkVoice } from "./voice.js";
/** What the app chooses in a Realtime session. The Hermes add-on fixes the model's other settings. */
export interface RealtimeSessionInput {
  voice: TalkVoice;
  instructions: string;
  tools: {
    type: "function";
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }[];
}
export type ActivityState =
  | "idle"
  | "thinking"
  | "working"
  | "waiting"
  | "blocked"
  | "done"
  | "disconnected"
  | "failed"
  | "interrupted";
/**
 * Avatar silhouettes by picker group, each in picker order. ios/AgentInterface/AvatarVocabulary.swift
 * mirrors these lists. The art and face anchor of each is in src/components/avatar-shapes.ts.
 */
export const avatarShapeGroups = {
  classic: [
    "blob",
    "pebble",
    "squircle",
    "capsule",
    "triangle",
    "hex",
    "drop",
    "circle",
    "diamond",
    "sparkle",
    "clover",
    "heart",
    "cookie",
    "pentagon",
    "burst",
    "alien",
    "flower",
    "sun",
  ],
  objects: [
    "cloud",
    "star",
    "egg",
    "shield",
    "chat",
    "lightbulb",
    "mug",
    "book",
    "camera",
    "magnifier",
    "controller",
    "barbell",
    "brain",
    "rocket",
    "palette",
    "paint-brush",
    "watering-can",
    "sprout",
    "cactus",
    "witch-hat",
  ],
  creatures: ["ghost", "cat", "bunny", "bull", "bear", "fox", "owl", "dino", "tars", "rocky"],
  seasonal: ["pumpkin", "bat", "turkey", "santa-hat", "reindeer", "snowman"],
} as const;
export type AvatarShapeGroup = keyof typeof avatarShapeGroups;
export const avatarShapes = [
  ...avatarShapeGroups.classic,
  ...avatarShapeGroups.objects,
  ...avatarShapeGroups.creatures,
  ...avatarShapeGroups.seasonal,
] as const;
export type AvatarShape = (typeof avatarShapes)[number];
export type SeasonalShape = (typeof avatarShapeGroups.seasonal)[number];
export const avatarEyes = ["round", "oval", "visor", "spark"] as const;
export type Eyes = (typeof avatarEyes)[number];
export const avatarAccessories = ["none", "hat", "glasses"] as const;
export type Accessory = (typeof avatarAccessories)[number];
export type Avatar =
  | {
      mode: "geometric";
      shape: AvatarShape;
      color: string;
      eyes: Eyes;
      accessory: Accessory;
      eyeWidth?: number;
      eyeHeight?: number;
      eyeSpacing?: number;
    }
  | { mode: "portrait"; src: string; origin: "uploaded" | "generated" };
export interface User {
  id: string;
  name: string;
  email: string;
  picture?: string;
}
export interface Preferences {
  presentation: "simple" | "advanced";
  theme: "system" | "light" | "dark";
  favorites: string[];
  modelFavorites?: ModelChoice[];
  defaultBotId?: string;
  sections: { id: string; name: string; botIds: string[] }[];
  followBots: string[];
  startPage?: "today" | "assistant";
  /** How assistant replies read: prose in bubbles, or flat text. Absent means "bubbles". */
  chatStyle?: "bubbles" | "classic";
  /** This person's own messages: the chat's light tint, or the assistant's color. Absent means "tint". */
  ownBubble?: "tint" | "solid";
  notifications?: {
    timezone: string;
    quietStart?: string;
    quietEnd?: string;
    batchMinutes: number;
  };
  /** Routines whose runs this person keeps out of their assistant's chat. Runs show by default. */
  hiddenRoutineRuns?: { botId: string; routineId: string }[];
  // --- Main assistant and check-ins (src/shared/main-assistant.ts) ---
  /**
   * This person's main assistant: one of their own personal assistants. The server owns it: a
   * preferences save never changes it, only PUT /preferences/main, so an older client keeps it.
   */
  mainBotId?: string;
  /** Proactive check-ins by the main assistant. Server-owned like mainBotId; PUT /preferences/check-ins. */
  checkIns?: CheckInSettings;
  /** Daily morning brief by the main assistant. Server-owned; PUT /preferences/morning-brief. */
  morningBrief?: MorningBriefSettings;
  /** This person dismissed the suggestion to choose a main assistant. */
  mainSuggestionDismissed?: boolean;
  // --- End main assistant ---
}
/** Preferences fields only their own routes change. A partial save ignores them. */
export type RoutedPreference = "modelFavorites" | "mainBotId" | "checkIns" | "morningBrief";
/** Fields a partial save may clear with `null`. Leaving any field out keeps it. */
export type ClearablePreference =
  | "defaultBotId"
  | "startPage"
  | "chatStyle"
  | "ownBubble"
  | "notifications"
  | "hiddenRoutineRuns"
  | "mainSuggestionDismissed";
type NotificationSettings = NonNullable<Preferences["notifications"]>;
/**
 * A partial preferences save, sent as a JSON Merge Patch (RFC 7396, `application/merge-patch+json`).
 * Each field it names replaces the saved one, `null` clears a clearable field, and a field left out
 * keeps the saved one. `notifications` merges key by key, and `null` there clears the quiet hours.
 */
export type PreferencesPatch = {
  [K in Exclude<keyof Preferences, RoutedPreference>]?: K extends "notifications"
    ?
        | {
            [N in keyof NotificationSettings]?: N extends "quietStart" | "quietEnd"
              ? NotificationSettings[N] | null
              : NotificationSettings[N];
          }
        | null
    : K extends ClearablePreference
      ? Preferences[K] | null
      : Preferences[K];
};
// --- Main assistant and check-ins ---
export interface CheckInSettings {
  enabled: boolean;
  /** Whole hours between check-ins, 1 to 4. */
  everyHours: number;
  /** The IANA timezone the main assistant reads as night, when it stays silent. */
  timezone: string;
}
export interface MorningBriefSettings {
  enabled: boolean;
  /** Local HH:MM clock time (24h, e.g. "07:30") when the main assistant delivers the morning brief. */
  timeOfDay: string;
  /** The IANA timezone the daily schedule runs in. */
  timezone: string;
}
// --- End main assistant ---
export const reasoningLevels = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;
export type ReasoningLevel = (typeof reasoningLevels)[number];
/**
 * Speed tiers supported across harnesses. `normal` and `fast` are active native tiers; `auto` and
 * `ultrafast` remain valid legacy values for older persisted settings.
 */
export const serviceTiers = ["normal", "auto", "fast", "ultrafast"] as const;
export type ServiceTier = (typeof serviceTiers)[number];
export interface InferenceOptions {
  reasoning: ReasoningLevel[];
  speed: ServiceTier[];
  defaultReasoning?: ReasoningLevel;
  defaultSpeed?: ServiceTier;
}
export interface InferenceSettings {
  reasoning: ReasoningLevel;
  speed: ServiceTier;
  /** Supported options for the assistant's current harness and model. Omitted by older servers. */
  options?: InferenceOptions;
}
export type InferenceSettingsUpdate = Partial<Pick<InferenceSettings, "reasoning" | "speed">>;
export interface ModelChoice {
  provider: string;
  model: string;
  /** Target harness when choosing across harnesses. Omitted by older clients. */
  harness?: string;
}
export interface ModelInfo {
  id: string;
  name: string;
  available: boolean;
  reasoning?: { levels: ReasoningLevel[]; default?: ReasoningLevel };
  speeds?: { tiers: ServiceTier[]; default?: ServiceTier };
  /** Actionable reason when this specific model is unavailable (e.g. CLI upgrade required). */
  unavailableReason?: string;
}
export interface ModelProviderConnection {
  state: "connected" | "needs_account" | "signed_out" | "unavailable";
  accountId?: string;
  accountLabel?: string;
  sources?: CredentialSource[];
  reason?: string;
}
export interface ModelProvider {
  id: string;
  name: string;
  aliases?: string[];
  /** The harness that serves this provider section. Omitted by older servers. */
  harness?: HarnessId;
  authenticated: boolean;
  /** Structured connection status for inline provider setup in model pickers. */
  connection?: ModelProviderConnection;
  warning?: string;
  models: ModelInfo[];
}
export interface ModelCatalog {
  providers: ModelProvider[];
  provider: string;
  model: string;
  harness?: HarnessId;
  credentialId?: string;
}
export interface ModelOptionsRequest {
  scope?: "bot" | "all";
  harness?: string;
  credentialId?: string;
  refresh?: boolean;
  userId?: string;
  shared?: boolean;
}
export interface Capability {
  supported: boolean;
  reason?: string;
}
export type CapabilityKey =
  | "chat"
  | "steering"
  /** Messages sent during a turn wait in a queue the person can see, reorder and cancel. */
  | "queueManagement"
  | "approvals"
  | "uploads"
  | "generatedFiles"
  | "botConfiguration"
  | "tools"
  | "skills"
  | "routines"
  | "durableEvents"
  | "idempotency"
  | "imageGeneration"
  | "stop"
  | "portraitGeneration"
  | "avatarMetadata"
  /** Live Talk: Hermes can mint OpenAI Realtime sessions on its ChatGPT sign-in. */
  | "liveVoice";
export type Capabilities = Record<CapabilityKey, Capability>;
/** Refuses with a 409 unless the runtime of `botId`, or the default runtime for undefined, supports `key`. */
export type RequireCapability = (key: CapabilityKey, botId: string | undefined) => Promise<void>;
/** The agent harnesses a bot can run on, in picker order. */
export const harnessIds = ["antigravity", "codex", "claude-code", "grok", "pi"] as const;
export type HarnessId = (typeof harnessIds)[number];
/** A harness the server can run bots on. An unavailable one carries the reason. */
export interface HarnessOption {
  id: string;
  available: boolean;
  reason?: string;
}
export interface Bot {
  id: string;
  name: string;
  /**
   * The agent harness this bot runs on, such as "codex" or "hermes". Absent from a server from
   * before harnesses, where every bot runs on Hermes.
   */
  harness?: string;
  /** Capabilities that differ from the bootstrap's for this bot's harness. Absent means the bootstrap's apply. */
  capabilities?: Partial<Capabilities>;
  description?: string;
  instructions?: string;
  model: string;
  /** A readable name for the model, filled by the server. Clients show it as given. */
  modelName?: string;
  provider?: string;
  /** The model account backing this assistant on native harnesses. Detail only. */
  credential?: {
    id: string;
    label: string;
    source: CredentialSource;
    state: CredentialHealthState;
  };
  enabledMcpServers?: string[];
  /** Every MCP server configured for this profile, enabled or not. Detail only. */
  availableMcpServers?: string[];
  shared: boolean;
  ownerId?: string;
  avatar?: Avatar;
  /** The Realtime voice it speaks with in live Talk. Unset means the default, marin. */
  voice?: TalkVoice;
  enabledTools?: string[];
  enabledSkills?: string[];
  sessionId?: string;
  activity: ActivityState;
  /** Latest canonical message preview from Hermes's roster, for the home list. */
  lastMessage?: { text: string; at?: string };
  /**
   * The latest message arrived after this person last read a chat they have opened before.
   * A chat they have never opened is not marked, so a new member's home starts quiet.
   */
  unread?: boolean;
}
/** The Hermes profile ID a new assistant gets from its name. */
export const botIdFor = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-|-$/g, "");
export interface BotInput {
  confirmModel?: boolean;
  name: string;
  description?: string;
  instructions: string;
  model: string;
  provider?: string;
  harness?: string;
  credentialId?: string;
  enabledMcpServers?: string[];
  shared: boolean;
  enabledTools?: string[];
  enabledSkills?: string[];
}
export interface FileRef {
  id: string;
  name: string;
  mime: string;
  size?: number;
  url?: string;
}
/**
 * A person's saved draft for one assistant. `revision` grows with every change, `reason` says
 * whether the latest change was an edit or the clear after a send, and `sentRevision` is the
 * revision of the latest such clear, or 0.
 */
export interface SavedDraft {
  text: string;
  attachments: FileRef[];
  revision: number;
  reason: "edit" | "sent";
  sentRevision: number;
}
export interface Message {
  id: string;
  runId?: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  createdAt?: string;
  sender?: Pick<User, "id" | "name">;
  files?: FileRef[];
  reasoning?: string;
  toolName?: string;
  toolCall?: ToolCall;
  /** Display provenance, independent of the model-facing role. Never grants access. */
  origin?: MessageOrigin;
}
export interface MessageOrigin {
  kind: "human" | "agent" | "scheduled" | "subagent" | "process" | "diagnostic";
  visibility: "conversation" | "activity";
  title?: string;
  name?: string;
  handle?: string;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments?: string;
  status: "running" | "completed" | "failed";
  result?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}
export interface Approval {
  id: string;
  title: string;
  detail: string;
  status: "pending" | "approved" | "denied" | "expired";
  expiresAt?: string;
}
export interface Activity {
  state: ActivityState;
  detail?: string;
  runId?: string;
  updatedAt?: string;
}
export interface AttentionRequest {
  id: string;
  kind: "clarify" | "official" | "secure" | "computer" | "terminal" | "connection";
  title: string;
  detail: string;
  /**
   * `multiple` lets a person choose several options, sent as one JSON array of strings. Absent means one.
   * `recommended` indexes the one option Hermes marked " (Recommended)"; see src/shared/recommended.ts.
   */
  questions?: {
    id: string;
    prompt: string;
    options?: string[];
    multiple?: boolean;
    recommended?: number;
  }[];
  secure?: SecureRequest;
  computer?: ComputerHandoff;
  terminal?: TerminalRequest;
  connection?: ConnectionRequest;
}
export interface Conversation {
  attention?: AttentionRequest[];
  confirmations?: ActionConfirmation[];
  botId: string;
  sessionId?: string;
  /**
   * The live Hermes session whose open requests `approvals` and `attention` list, which
   * discovered events name as `sessionId`. Server-side only; clients never receive it.
   */
  requestSessionId?: string;
  messages: Message[];
  activity: Activity;
  approvals: Approval[];
  files: FileRef[];
  toolCalls?: ToolCall[];
  /** Set when the runtime already cut history to the requested window. */
  window?: {
    /** Visible messages before the window. */
    earlier: number;
    /** The earlier messages the app still needs: those with files, and the prompts their replies answer. */
    context: Message[];
    /** The window's `before`, when the runtime ended it just before that message and left out everything after. */
    before?: string;
  };
  /**
   * The structural version this read reflects, at the least: the runtime's version when the read began.
   * Compare with `compareVersions` in shared/inflight.ts. Absent from a runtime that does not track one.
   */
  version?: string;
}
export interface Inflight {
  botId: string;
  message: Message;
  activity: Activity;
  toolCalls: ToolCall[];
}
/**
 * What `event: inflight-delta` carries on a stream opened with `?inflight=2`: growth of the reply
 * the stream last sent whole. The base lengths say how much of each field the sender had already
 * sent, so a receiver holding anything else must reload. `toolCalls` is present only when it changed.
 */
export interface InflightDelta {
  botId: string;
  messageId: string;
  baseTextLength: number;
  baseReasoningLength: number;
  appendText?: string;
  appendReasoning?: string;
  activity: Activity;
  toolCalls?: ToolCall[];
}
/**
 * The running turn's saved messages, as one read found them: the tail of the conversation from the
 * turn's prompt on, without the live reply. `after` names the message just before `messages[0]`,
 * null when the turn starts the conversation, and is absent when the read did not include it.
 */
export interface TurnRows {
  messages: Message[];
  after?: string | null;
}
/** A live reply with the read it was built on, as the runtime reports it to `?inflight=3` streams. */
export interface LiveTurn extends Inflight {
  /** The structural version of the read whose saved messages the live reply leaves out. */
  version: string;
  turn: TurnRows;
}
/**
 * What `event: turn` carries on a stream opened with `?inflight=3`: the running turn whole, its saved
 * messages and its live reply, both from one read at `version`. Growth after it arrives as
 * `inflight-delta` events based on this event's `message`.
 */
export interface TurnEvent extends Inflight, TurnRows {
  version: string;
}
export interface ConversationOptions {
  /** The app's history window, cut by the runtime when it can. */
  window?: {
    start?: string;
    turns?: number;
    /**
     * Ends the window just before this message, counting `turns` back from it in place of `start`: an earlier page for a
     * client that holds everything from this message on. Such a read holds no running turn and no live reply.
     */
    before?: string;
  };
  /** false reads current state, approvals and requests without history, as write checks need. */
  history?: false;
  /** Filled by the runtime with how it served this read, for Server-Timing. Never part of the result. */
  timing?: ReadTiming;
}
/** Where one conversation read spent its time, in milliseconds. */
export interface ReadTiming {
  /** The add-on open's round trip, when this read made one. */
  hermes?: number;
  /** The add-on's own phases, when it reports them. */
  addon?: Record<string, number>;
  /** What the add-on's caches did for this open, as counts rather than milliseconds, when it reports them. */
  caches?: Record<string, number>;
  /** Whether the read joined another reader's read instead of asking Hermes. */
  shared?: boolean;
}
export interface Tool {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}
export interface Skill {
  required?: boolean;
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}
export interface Routine {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  schedule: string;
  enabled: boolean;
  recipientIds?: string[];
  /**
   * Group chats this routine also posts its results in, as a message from the routine. Only rooms the
   * viewer can open are listed; saving keeps the ones they cannot see. Undefined leaves them unchanged.
   */
  roomIds?: string[];
  /**
   * Server only, never sent to clients: the delivery fields as Hermes stores them, which the server reads
   * (src/server/delivery-targets.ts) to check every group chat the routine posts in.
   */
  delivery?: { deliver?: unknown; failure_deliver?: unknown; origin?: unknown };
  skills?: string[];
  model?: string | null;
  provider?: string | null;
  /** null inherits profile tools; [] is a native zero-tool allowlist. */
  enabledToolsets?: string[] | null;
  script?: string | null;
  noAgent?: boolean;
  /** Native job IDs in this profile, plus "self" for continuity. */
  contextFrom?: string[] | null;
  /** A run is in flight now, which Stop run can end. Read only. */
  running?: boolean;
  /** Server only: Hermes has claimed a run of this routine, with a copy of it as it was then. Read only. */
  inFlight?: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: string;
  lastError?: string;
  lastDeliveryError?: string;
  /** Native scheduler timezone, quiet hours, and missed-run policy. */
  timezone?: string | null;
  quietHours?: { start: string; end: string } | null;
  missedPolicy?: "skip" | "run_once" | null;
  /** Kept by WildBots for a feature, not edited as a routine: "check-in" or "morning-brief". */
  managed?: "check-in" | "morning-brief";
  /** Server only, never sent to clients: native job settings the app does not read, such as a monitor script. */
  nativeOverrides?: string[];
}
export interface Bootstrap {
  user: User;
  household: User[];
  preferences: Preferences;
  bots: Bot[];
  /** Personal topic channels created under the member's main assistant. */
  channels?: TopicChannel[];
  capabilities: Capabilities;
  connection: RuntimeStatus;
  /**
   * True when the server has had no roster from Hermes since it started, so `bots` is empty, or missing
   * a runtime's assistants, for that reason and says nothing about who is on the roster. Treat it as no
   * roster: keep what was shown. A cached roster with rows is not this; its rows are marked
   * `disconnected` and who is on it stands. Absent from an older server.
   */
  rosterUnknown?: boolean;
  csrfToken: string | null;
  /** This person's private key for deriving form request IDs; see formRequestId. Absent from an older server. */
  formKey?: string;
  vapidPublicKey?: string;
  /** The newest distributed iOS build, when the host advertises one. */
  nativeApp?: { latestBuild: number; updateUrl: string };
  /** The native harnesses new bots can use. Absent or empty from a server that runs only Hermes. */
  harnesses?: HarnessOption[];
}
export interface Submission {
  reviewedInterruption?: boolean;
  /** Server-only attempt context, never part of the recorded submission or native payload. */
  reviewedUncertain?: boolean;
  requestId: string;
  botId: string;
  text: string;
  attachments: FileRef[];
  senderId: string;
  /** The draft revision this message was written on. Older clients omit it. */
  draftBaseRevision?: number;
  /** The user message this one retries. A retry never reads, merges or clears the sender's draft. */
  retryOf?: string;
  /**
   * Spoken in live Talk. A new turn runs on Hermes's voice route (`auxiliary.voice_chat`), which
   * sets its own reasoning effort; a steer joins the running turn unchanged. Only the server sets it,
   * on the send to Hermes, never in the recorded request.
   */
  voice?: boolean;
}
export interface SubmissionReceipt {
  requestId: string;
  status: "accepted" | "uncertain" | "rejected" | "interrupted";
  runId?: string;
  messageId?: string;
  message?: string;
  /**
   * The text the server recorded under this request ID, from `GET /submissions/:id` and only to the
   * person who sent it. A form card compares it with its own answers, since another tab or device
   * may have sent different answers under the same derived ID.
   */
  text?: string;
}
export interface RuntimeEvent {
  id: string;
  files?: FileRef[];
  botId: string;
  runId?: string;
  routineId?: string;
  /** The live Hermes session the event happened in, as `Conversation.requestSessionId` names it. */
  sessionId?: string;
  kind: "completed" | "approval" | "failed" | "interrupted" | "activity";
  /** The pending approval an approval event asked about, from add-ons that report it. */
  approvalId?: string;
  title: string;
  body?: string;
  occurredAt: string;
}
// --- Main assistant delegation ---
export interface DelegationTarget {
  id: string;
  name: string;
  description?: string;
}
/**
 * Per profile, every assistant: the member it serves ("the household" for a shared one), whether it is
 * that member's main assistant (which must ask before reaching `shared`), whether it is anyone's own,
 * the member's personal assistants it may reach, and the household-visible ones.
 */
export type DelegationPolicies = Record<
  string,
  {
    member: string;
    main: boolean;
    owned: boolean;
    personal: DelegationTarget[];
    shared: DelegationTarget[];
  }
>;
// --- End main assistant delegation ---
export interface RuntimeDiscovery {
  cursor: string;
  events: RuntimeEvent[];
}
export interface RuntimeStatus {
  connected: boolean;
  code?:
    | "not_configured"
    | "invalid_config"
    | "connecting"
    | "unreachable"
    | "unauthorized"
    | "addon_missing"
    | "incompatible"
    | "ready"
    | "reconnecting"
    | "closed";
  version?: string;
  /** ISO 8601 commit time of `version`, when the Hermes updater has recorded it. */
  revisionDate?: string;
  detail?: string;
  address?: string;
  retryAt?: string;
  lastConnectedAt?: string;
}
/**
 * What a runtime reports so a send can be timed against its own Hermes run. Each call is synchronous and in
 * the order the socket delivered what it reports.
 */
export interface TurnWatcher {
  /** A session frame that starts a turn, streams text or reasoning, or ends one. Runs on every token, so it stays cheap. */
  frame(sessionId: string, event: "start" | "text" | "end"): void;
  /**
   * A conversation read of this assistant found runId open on the session (undefined: no app run was open),
   * and no turn started or ended there between the read's start and this call. running is Hermes's own flag.
   */
  run(sessionId: string, botId: string, runId: string | undefined, running: boolean): void;
  /** The socket dropped, so frames may have been missed. Called before the runtime forgets its sessions. */
  disconnected(): void;
}

/** One agent harness behind the app. A refusal the person can act on is a `RuntimeRefusal` (`shared/errors.ts`). */
export interface Runtime {
  setRoutineEnabled?: (botId: string, routineId: string, enabled: boolean) => Promise<void>;
  /** Stops the routine's run in flight, leaving its schedule alone. Whether a run was stopped. */
  stopRoutineRun?: (botId: string, routineId: string) => Promise<boolean>;
  routineResults?: (botId: string, routineId: string) => Promise<RoutineResult[]>;
  routineOutput?: (botId: string, routineId: string, resultId: string) => Promise<RoutineOutput>;
  groupRequest?: (input: GroupRequest) => Promise<GroupResponse>;
  /** Announces a change to one group chat (messages, turn activity, settings, stop). Unsubscribe with the returned function. */
  watchGroup?: (roomId: string, changed: () => void) => () => void;
  transcribeVoice?: (
    botId: string,
    input: { mime: string; data: Buffer },
  ) => Promise<{ text: string; provider?: string }>;
  synthesizeVoice?: (
    botId: string,
    text: string,
  ) => Promise<{ data: Buffer; mime: string; provider?: string }>;
  automationRequest?: AutomationRequester;
  experienceRequest?: ExperienceRequester;
  vaultRequest?: (input: VaultRequest) => Promise<VaultResponse>;
  computerRequest?: (input: ComputerRequest) => Promise<ComputerStatus | ComputerAttachment>;
  connectComputerDisplay?: (attachment: ComputerAttachment) => import("ws").WebSocket;
  inferenceSettings?: (
    botId: string,
    update?: InferenceSettingsUpdate,
  ) => Promise<InferenceSettings>;
  modelOptions?: (profile?: string, options?: ModelOptionsRequest) => Promise<ModelCatalog>;
  integrationRequest?: (
    input: IntegrationRequest,
  ) => Promise<IntegrationCatalog | IntegrationConnection | IntegrationFlow | { ok: true }>;
  /** Continue or Not now on an assistant's connection request. Hermes checks it belongs to that profile's conversation. */
  connectionRequest?: (input: ConnectionRequestSettle) => Promise<ConnectionRequestResult>;
  status: () => Promise<RuntimeStatus>;
  reconnect?: () => Promise<RuntimeStatus>;
  /**
   * What the runtime serving this assistant supports. Without an assistant, the default runtime's: the one set clients
   * get for the whole roster, and the one a new assistant is created on.
   */
  capabilities: (botId?: string) => Promise<Capabilities>;
  canonicalSubmit?: (botId?: string) => Promise<boolean>;
  listBots: () => Promise<Bot[]>;
  botDetail?: (botId: string) => Promise<Bot>;
  watchRoster?: (changed: () => void) => () => void;
  saveBot: (input: BotInput, id?: string) => Promise<Bot>;
  deleteBot: (id: string) => Promise<void>;
  /**
   * Interrupts the assistant's session, which Hermes does for every run and every member's queued message in it. Refuses with
   * a 409 and sends nothing when no run is open, or, with `runId`, when the open run is another one.
   */
  stop: (botId: string, runId?: string) => Promise<void>;
  generatePortrait: (botId: string, prompt: string) => Promise<FileRef>;
  setAvatar?: (botId: string, avatar: Avatar) => Promise<void>;
  /** Saves the Talk voice with the profile, beside its avatar. */
  setVoice?: (botId: string, voice: TalkVoice) => Promise<void>;
  /** A Realtime client secret on Hermes's ChatGPT sign-in, for a session the add-on completes. */
  realtimeSession?: (input: RealtimeSessionInput) => Promise<TalkSession>;
  conversation: (botId: string, options?: ConversationOptions) => Promise<Conversation>;
  /**
   * An inflight notice patches live state; an omitted kind means refetch. Unsubscribe with the returned function.
   * A refetch notice for a change that a turn event carries whole, such as a tool finishing, names the structural
   * version the turn read after it reaches in `turnVersion`. A stream that sends turn events may hold its notice
   * until that event goes, and send it only if none does; any other caller ignores the version.
   */
  watch?: (
    botId: string,
    changed: (kind?: "inflight" | "urgent", turnVersion?: string) => void,
  ) => () => void;
  /** The live reply, built only on what a client's conversation read stored, for `?inflight=1` and `?inflight=2`. */
  inflight?: (botId: string) => Inflight | undefined;
  /**
   * The live reply with the running turn's saved messages, for `?inflight=3`, built on the latest client read
   * or turn read (see `followTurns`).
   */
  turn?: (botId: string) => LiveTurn | undefined;
  /**
   * Keeps the running turn readable for `turn` while the returned function is not called: after a change to
   * the turn's structure, the runtime reads the turn itself, at most once at a time per assistant, and calls
   * `restored` once a live reply can be built again. Watchers and `inflight` never see these reads.
   */
  followTurns?: (botId: string, restored: () => void) => () => void;
  /** Reports the turn events a send is timed by, in frame order. Unsubscribe with the returned function. */
  watchTurns?: (watcher: TurnWatcher) => () => void;
  submit: (input: Submission) => Promise<SubmissionReceipt>;
  /** `botId` names the assistant the request was sent to, when the caller knows it. Without it, every runtime is asked. */
  lookupSubmission: (requestId: string, botId?: string) => Promise<SubmissionReceipt | null>;
  steer: (input: Submission) => Promise<SubmissionReceipt>;
  answerRequest: (botId: string, id: string, answers: Record<string, string>) => Promise<void>;
  approve: (
    botId: string,
    approvalId: string,
    decision: "approved" | "denied",
    senderId: string,
    /** How far an approval reaches. Absent means this one command. */
    scope?: ApprovalScope,
  ) => Promise<void>;
  upload: (botId: string, input: { name: string; mime: string; data: Buffer }) => Promise<FileRef>;
  /**
   * The body never yields more than maxBytes; a larger file is refused with file_too_large. `botId` is the assistant
   * the ID's signature names (see `fileBotId`), when the caller already checked it.
   */
  download: (id: string, maxBytes: number, botId?: string) => Promise<DownloadedFile>;
  /** The assistant a file ID belongs to, only when its signature is genuine. */
  fileBotId?: (id: string) => string | undefined;
  tools: (botId: string) => Promise<Tool[]>;
  setTools: (botId: string, ids: string[]) => Promise<void>;
  skills: (botId: string) => Promise<Skill[]>;
  setSkills: (botId: string, ids: string[]) => Promise<void>;
  /**
   * With `botId`, only that assistant's runtime is asked. The list may still hold other assistants' routines, so a
   * caller that wants one assistant's filters by `botId`. Without it, the list is complete or the call fails: callers
   * reconcile and prune by what it leaves out.
   */
  routines: (botId?: string) => Promise<Routine[]>;
  saveRoutine: (input: Omit<Routine, "id">, id?: string) => Promise<Routine>;
  /** `botId` names the assistant whose job this is: Hermes lets several hold one ID. */
  deleteRoutine: (id: string, botId: string) => Promise<void>;
  /** Events after `cursor` from one event source (see `eventSources`), the default runtime without one. */
  discoverEvents: (cursor: string, source?: string) => Promise<RuntimeDiscovery>;
  /**
   * Each runtime whose events `discoverEvents` reads, with a cursor of its own. Absent: only the default runtime.
   * A runtime that has this refuses, in `discoverEvents`, a source without durable events.
   */
  eventSources?: () => string[];
  /**
   * Who each assistant may see and reach, replacing every earlier policy. Resolves once Hermes holds
   * it, with the roster protocol Hermes enforces: 0 when this add-on has no gate, so nothing is
   * enforced. Absent when the runtime can't send rosters at all.
   */
  delegationPolicy?: (policies: DelegationPolicies) => Promise<number>;
  /**
   * Routine results Hermes still holds for delivery from this assistant's profile, each keeping the
   * destination its run had. Throws when they can't be read. Absent when the add-on can't say.
   */
  routineDeliveries?: (botId: string) => Promise<{ id: string; name: string }[]>;
  close: () => Promise<void>;
}
export type DownloadedFile = {
  name: string;
  mime: string;
  size?: number;
  // A web stream, so cancelling it reaches the source instead of waiting on a pending read.
  body: ReadableStream<Uint8Array>;
};
export const defaultPreferences: Preferences = {
  presentation: "simple",
  theme: "system",
  favorites: [],
  sections: [],
  followBots: [],
};

// --- Approval scopes and steering (Workstream B). Additive fields merged into the interfaces above. ---
/** A request.answer choice Hermes can offer for one approval. */
export type ApprovalChoice = "once" | "session" | "always" | "deny";
/** How far an approval reaches: this command, this conversation, or this assistant from now on. */
export type ApprovalScope = Exclude<ApprovalChoice, "deny">;
export interface Approval {
  /** The choices Hermes offered for this request, in its order. Absent from an older Hermes: approve once or decline. */
  choices?: ApprovalChoice[];
  /** The command patterns "Always allow" saves, such as "recursive delete". */
  patterns?: string[];
  /** The command as Hermes shows it, already redacted by Hermes, when the description is not the command itself. */
  command?: string;
}
export interface Message {
  /** The add-on admitted this person's message into the task that was already running. Absent when unknown. */
  steered?: boolean;
  /**
   * An assistant message that is a progress line, such as "I'll check the forecast first", written
   * before it used tools. It is the assistant talking, but never the answer: it is not a reply to
   * read aloud, copy, notify about or count as unread. Absent on every other message.
   */
  interim?: boolean;
}
/**
 * What Hermes did with an accepted new task's turn. `started`: it started the turn. `queued`: it put the text in
 * its busy queue, which may merge it into a queued prompt or drop it as a copy of the running one, so no separate
 * later turn is promised. `joined`: it put the text into the running turn. `none`: a typed stop phrase ended
 * Hermes's voice chat and nothing was admitted. `unknown`: an answer neither the add-on nor this server knows,
 * never taken for a started turn.
 */
export type AdmissionTurn = "started" | "queued" | "joined" | "none" | "unknown";
export interface SubmissionReceipt {
  /** Whether this message joined the running task. Absent from an older add-on. */
  steered?: boolean;
  /**
   * What Hermes did with this message's turn, on an accepted new task only, from the admission answer and from a
   * receipt lookup alike. Absent when nobody can say: an answer saved by an add-on older than the field, a steer (see
   * `steered`), or a receipt that is not accepted. Never read a missing one as `started`.
   */
  turn?: AdmissionTurn;
  /**
   * The assistant's structural version, as `Conversation.version`, when Hermes's admission answer reached this
   * server. A conversation read with a newer version was asked after Hermes finished admitting the message, so
   * what it reports is past this admission. Accepted answers from Hermes only; never comparable across restarts.
   */
  admittedVersion?: string;
}
/** An assistant's always-allowed command patterns and Hermes's own review of routine commands. */
export interface ApprovalSettings {
  supported: boolean;
  reason?: string;
  allowlist: string[];
  /** Hermes's approvals.mode: smart lets its guardian approve routine commands; off never asks. */
  mode: "manual" | "smart" | "off";
  canManageAutoReview: boolean;
}
// --- End approval scopes and steering. ---
