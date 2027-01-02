import {
  NATIVE_HARNESS_KINDS,
  type CredentialHealthState,
  type CredentialSource,
  type FallbackTarget,
} from "./harness.js";
import type { ActionConfirmation } from "./confirmations.js";
import type { TopicChannel } from "./channels.js";
import type { ExperienceRequester } from "./experience.js";
import type { RoutineSearchOptions, SearchCursor, SearchHit } from "./discovery.js";
import type {
  IntegrationRequest,
  IntegrationCatalog,
  IntegrationConnection,
  IntegrationFlow,
} from "./integrations.js";
import type {
  ComputerRequest,
  ComputerStatus,
  ComputerAttachment,
  ComputerHandoff,
  ComputerHandoffResult,
} from "./computer.js";
import type { SecureRequest, VaultRequest, VaultResponse } from "./vault.js";
import type { GroupRequest, GroupResponse, RoutineOutput, RoutineResult } from "./collaboration.js";
import type { TalkSession, TalkVoice } from "./voice.js";
/** What the app chooses in a Realtime session. The voice service fixes the model's other settings. */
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
export const activityStates = [
  "idle",
  "thinking",
  "working",
  "waiting",
  "blocked",
  "done",
  "disconnected",
  "failed",
  "interrupted",
] as const;
export type ActivityState = (typeof activityStates)[number];
export const ACTIVE_ACTIVITY_STATES: ReadonlySet<ActivityState> = new Set([
  "thinking",
  "working",
  "waiting",
  "blocked",
]);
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
export const avatarEyes = [
  "round",
  "oval",
  "visor",
  "spark",
  "dots",
  "sleepy",
  "cat",
  "pixel",
  "cyclops",
  "none",
] as const;
export type Eyes = (typeof avatarEyes)[number];
export const avatarAccessories = ["none", "hat", "glasses"] as const;
export type Accessory = (typeof avatarAccessories)[number];
export const avatarFinishes = ["flat", "duotone", "soft-3d", "ink", "grain"] as const;
export type AvatarFinish = (typeof avatarFinishes)[number];
export const avatarPatterns = ["none", "belly", "stripes", "spots", "split", "blush"] as const;
export type AvatarPattern = (typeof avatarPatterns)[number];
export const avatarMouths = ["none", "smile", "cat", "o", "mustache"] as const;
export type AvatarMouth = (typeof avatarMouths)[number];
export const avatarHeadwear = [
  "none",
  "hat",
  "beanie",
  "crown",
  "headphones",
  "sprout",
  "halo",
  "antenna",
  "bow",
] as const;
export type AvatarHeadwear = (typeof avatarHeadwear)[number];
export const avatarEyewear = ["none", "glasses", "shades", "monocle", "star-glasses"] as const;
export type AvatarEyewear = (typeof avatarEyewear)[number];
export const avatarFlairs = ["none", "loop", "sparkles", "halo-ring"] as const;
export type AvatarFlair = (typeof avatarFlairs)[number];
export const avatarVibes = ["calm", "lively", "energetic", "still"] as const;
export type AvatarVibe = (typeof avatarVibes)[number];
export const wispVariants = ["loop", "orbit", "ribbon", "scribble", "spirit", "thread"] as const;
export type WispVariant = (typeof wispVariants)[number];
export const wispStrokeStyles = ["smooth", "tapered", "sketch", "dotted"] as const;
export type WispStrokeStyle = (typeof wispStrokeStyles)[number];
export const wispCoreStyles = ["solid", "soft", "ring", "none"] as const;
export type WispCoreStyle = (typeof wispCoreStyles)[number];
export const wispEyes = ["none", "dots", "oval", "spark"] as const;
export type WispEyes = (typeof wispEyes)[number];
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
      finish?: AvatarFinish;
      accentColor?: string;
      pattern?: AvatarPattern;
      mouth?: AvatarMouth;
      eyeColor?: string;
      headwear?: AvatarHeadwear;
      eyewear?: AvatarEyewear;
      flair?: AvatarFlair;
      vibe?: AvatarVibe;
    }
  | {
      mode: "wisp";
      variant: WispVariant;
      color: string;
      inkColor?: string;
      strokeStyle?: WispStrokeStyle;
      coreStyle?: WispCoreStyle;
      seed?: number;
      eyes?: WispEyes;
      vibe?: AvatarVibe;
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
    ? | {
          [N in keyof NotificationSettings]?: N extends "quietStart" | "quietEnd"
            ? NotificationSettings[N] | null
            : NotificationSettings[N];
        }
      | null
    : K extends ClearablePreference
      ? Preferences[K] | null
      : Preferences[K];
};
export interface CheckInSettings {
  enabled: boolean;
  /** Whole hours between check-ins, 1 to 4. */
  everyHours: number;
  /** The IANA timezone the main assistant reads as night, when it stays silent. */
  timezone: string;
  /** As on a routine: may sign in and change things unattended. Left out of a save, it stays. */
  allowUnattendedActions?: boolean;
}
export interface MorningBriefSettings {
  enabled: boolean;
  /** Local HH:MM clock time (24h, e.g. "07:30") when the main assistant delivers the morning brief. */
  timeOfDay: string;
  /** The IANA timezone the daily schedule runs in. */
  timezone: string;
  /** As on a routine: may sign in and change things unattended. Left out of a save, it stays. */
  allowUnattendedActions?: boolean;
}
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
  | "uploads"
  | "generatedFiles"
  | "botConfiguration"
  | "skills"
  | "routines"
  | "durableEvents"
  | "idempotency"
  | "imageGeneration"
  | "stop"
  | "avatarMetadata"
  /** Live Talk: minting OpenAI Realtime sessions. */
  | "liveVoice";
export type Capabilities = Record<CapabilityKey, Capability>;
/** Refuses with a 409 unless the runtime of `botId`, or the default runtime for undefined, supports `key`. */
export type RequireCapability = (key: CapabilityKey, botId: string | undefined) => Promise<void>;
/** The agent harnesses a bot can run on, in picker order. */
export const harnessIds = NATIVE_HARNESS_KINDS;
export type HarnessId = (typeof harnessIds)[number];
/** A harness the server can run bots on. An unavailable one carries the reason. */
export interface HarnessOption {
  id: string;
  available: boolean;
  reason?: string;
}
export interface Bot {
  fallbacks?: FallbackTarget[] | null;
  fallbackCount?: number;
  fallbackDefault?: Omit<FallbackTarget, "credentialId"> | null;
  id: string;
  name: string;
  /**
   * The native agent harness this bot runs on, such as "codex" or "claude-code".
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
  /** Created as a topic channel under a main assistant, so it can't be chosen as one. */
  topicChannel?: boolean;
  avatar?: Avatar;
  /** The Realtime voice it speaks with in live Talk. Unset means the default, marin. */
  voice?: TalkVoice;
  enabledTools?: string[];
  enabledSkills?: string[];
  sessionId?: string;
  activity: ActivityState;
  /** Latest canonical message preview from the runtime's roster, for the home list. */
  lastMessage?: { text: string; at?: string };
  /**
   * The latest message arrived after this person last read a chat they have opened before.
   * A chat they have never opened is not marked, so a new member's home starts quiet.
   */
  unread?: boolean;
}
/** The profile ID a new assistant gets from its name. */
export const botIdFor = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-|-$/g, "");
/** Whether a string is a safe canonical assistant ID (path-safe single segment). */
export const validBotId = (id: string) => /^[a-z0-9_-]+$/.test(id) && !/\s/.test(id);
export interface BotInput {
  /** Omit to preserve, null to inherit, [] to disable, otherwise try these in order. */
  fallbacks?: FallbackTarget[] | null;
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
export interface AttachmentInput {
  name: string;
  mime: string;
  /** Staged paths are private to the server and valid only until upload resolves. */
  data: Buffer | { paths: string[]; length: number; retry?: { key: string; fingerprint: string } };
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
  routineId?: string;
  runId?: string;
  /** For a relayed hand-off: the assistants that sent the earlier ones. */
  via?: string[];
  /** Members whose private assistant this came from. Nobody else reads it. */
  privateTo?: string[];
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
  /** Set on the calls of a hand-off's turn, so each is read by the same rule as its messages. */
  origin?: MessageOrigin;
  /**
   * Set when a conversation read asked for previews (`compactTools=1`) and cut this settled call's long
   * `arguments` or `result` to one. `GET /bots/:id/tool-calls/:callId` answers the call whole.
   */
  compacted?: true;
}
export interface Activity {
  state: ActivityState;
  detail?: string;
  runId?: string;
  updatedAt?: string;
  /** A short ID for a failed or cut-off reply, to quote when asking what went wrong. */
  reference?: string;
}
export interface AttentionRequest {
  id: string;
  kind: "clarify" | "official" | "secure" | "computer";
  title: string;
  detail: string;
  /** `multiple` lets a person choose several options, sent as one JSON array of strings. Absent means one. */
  questions?: {
    id: string;
    prompt: string;
    options?: string[];
    multiple?: boolean;
    /** Index of the one option marked "(Recommended)". Absent when none or several are marked. */
    recommended?: number;
  }[];
  secure?: SecureRequest;
  computer?: ComputerHandoff;
  /** Set on what a hand-off's turn asks for, and never sent to clients. */
  origin?: MessageOrigin;
}
export interface Conversation {
  attention?: AttentionRequest[];
  confirmations?: ActionConfirmation[];
  botId: string;
  sessionId?: string;
  messages: Message[];
  activity: Activity;
  files: FileRef[];
  toolCalls?: ToolCall[];
  /** Set when the runtime already cut history to the requested window. */
  window?: {
    /** Visible messages before the window. */
    earlier: number;
    /** The earlier messages the app still needs: those with files, and the prompts their replies answer. */
    context: Message[];
    /** Where the window starts in this app's saved history, from a runtime that keeps it there. */
    beforeSeq?: number;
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
  /** false reads current state and requests without history, as write checks need. */
  history?: false;
}
export interface Skill {
  required?: boolean;
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}
export interface Routine {
  /** Version of the saved configuration, independent of execution history. */
  revision?: number;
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
  skills?: string[];
  model?: string | null;
  provider?: string | null;
  script?: string | null;
  /** Who answers for the script, as a sentence to show. Read only; only routines with a script have it. */
  scriptOwner?: string;
  noAgent?: boolean;
  /** Native job IDs in this profile, plus "self" for continuity. */
  contextFrom?: string[] | null;
  /** A run is in flight now, which Stop run can end. Read only. */
  running?: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: string;
  lastError?: string;
  lastDeliveryError?: string;
  /** Native scheduler timezone, quiet hours, and missed-run policy. */
  timezone?: string | null;
  quietHours?: { start: string; end: string } | null;
  missedPolicy?: "skip" | "run_once" | null;
  /**
   * Lets unattended runs fill saved logins and use connected tools that change things. Left out
   * when saving keeps the current choice; a new routine starts without it.
   */
  allowUnattendedActions?: boolean;
  /** Kept by WildBots for a feature, not edited as a routine: "check-in" or "morning-brief". */
  managed?: "check-in" | "morning-brief";
}
export interface RoutineCreateReceipt {
  requestId: string;
  creatorId: string;
  payloadHash: string;
}
/** Who a routine save is for, decided by the server and never read from the request body. */
export interface RoutineSaveContext {
  /** Set when the save passed the script check, to record who answers for the script. */
  scriptAuthorId?: string;
  /** Ends the unattended permission of the routines that read this one, as it is written. */
  revokeReaders?: boolean;
  /** When set, commits recipients in the same transaction as the routine record. */
  recipientIds?: string[];
  /** When set on creation, records this receipt in the same transaction as the new routine. */
  createReceipt?: RoutineCreateReceipt;
  /** Called by a store-backed runtime once it has atomically committed recipients and receipt. */
  onAtomicCommit?: () => void;
}
export interface WidgetActivity {
  activeRuns: Record<string, string>;
  pendingApprovals: Record<string, string>;
  approvalTitles: Record<string, string>;
}
export interface Bootstrap {
  canManageHousehold?: boolean;
  widgetActivity?: WidgetActivity;
  user: User;
  household: User[];
  preferences: Preferences;
  bots: Bot[];
  /** Personal topic channels created under the member's main assistant. */
  channels?: TopicChannel[];
  capabilities: Capabilities;
  connection: RuntimeStatus;
  csrfToken: string | null;
  /** This person's private key for deriving form request IDs; see formRequestId. Absent from an older server. */
  formKey?: string;
  vapidPublicKey?: string;
  /** The newest distributed iOS build, when the host advertises one. */
  nativeApp?: { latestBuild: number; updateUrl: string };
  /** The native harnesses new bots can use. */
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
   * Spoken in live Talk. A new turn marks the submission as spoken; a steer joins the running turn
   * unchanged. Only the server sets it on runtime dispatch, never in the recorded request.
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
  sessionId?: string;
  kind: "completed" | "approval" | "failed" | "interrupted" | "activity";
  /** A routine run that never started. Its kind is "interrupted", which older clients understand. */
  missed?: boolean;
  title: string;
  body?: string;
  occurredAt: string;
}
export interface RuntimeDiscovery {
  cursor: string;
  events: RuntimeEvent[];
}
export interface RuntimeStatus {
  connected: boolean;
  code?: "not_configured" | "ready" | "closed";
  version?: string;
  detail?: string;
  address?: string;
  retryAt?: string;
  lastConnectedAt?: string;
}

/** An inflight notice may flag the first nonblank reply text so it can skip the batching delay. */
export type ConversationListener = (
  kind?: "inflight" | "urgent",
  turnVersion?: string,
  firstText?: boolean,
) => void;

/** One agent harness behind the app. A refusal the person can act on is a `RuntimeRefusal` (`shared/errors.ts`). */
export interface Runtime {
  activeTurn?: (botId: string) => { runId: string; origin?: MessageOrigin } | undefined;
  /** Milliseconds since epoch, absent until the enabled scheduler has polled successfully. */
  schedulerLastSuccessfulPollAt?: () => number | undefined;
  setRoutineEnabled?: (botId: string, routineId: string, enabled: boolean) => Promise<void>;
  /** Stops the routine's run in flight, leaving its schedule alone. Whether a run was stopped. */
  stopRoutineRun?: (botId: string, routineId: string) => Promise<boolean>;
  routineResults?: (botId: string, routineId: string, sinceMs?: number) => Promise<RoutineResult[]>;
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
  experienceRequest?: ExperienceRequester;
  /** One page across the caller's visible assistants, most relevant then newest first. */
  searchTranscripts?: (
    botIds: readonly string[],
    query: string,
    before: (SearchCursor & { bot: string }) | undefined,
    /** Which saved messages the person searching may read. Others never match. */
    readable: (botId: string, seq: number) => boolean,
  ) => Promise<SearchHit[]>;
  /** One page of retained routine outputs across the caller's visible assistants. */
  searchRoutineRuns?: (
    botIds: readonly string[],
    query: string,
    options: RoutineSearchOptions,
  ) => Promise<
    {
      id: string;
      routineId: string;
      botId: string;
      routineName: string;
      title: string;
      preview?: string;
      /** Full secret-redacted error text when `preview` came from a failed run's error rather than its output. */
      error?: string;
      startedAt: string;
      finishedAt?: string;
    }[]
  >;
  vaultRequest?: (input: VaultRequest) => Promise<VaultResponse>;
  computerRequest?: (
    input: ComputerRequest,
  ) => Promise<ComputerStatus | ComputerAttachment | ComputerHandoffResult>;
  inferenceSettings?: (
    botId: string,
    update?: InferenceSettingsUpdate,
  ) => Promise<InferenceSettings>;
  modelOptions?: (profile?: string, options?: ModelOptionsRequest) => Promise<ModelCatalog>;
  integrationRequest?: (
    input: IntegrationRequest,
  ) => Promise<IntegrationCatalog | IntegrationConnection | IntegrationFlow | { ok: true }>;
  status: () => Promise<RuntimeStatus>;
  reconnect?: () => Promise<RuntimeStatus>;
  /**
   * What the runtime serving this assistant supports. Without an assistant, the default runtime's: the one set clients
   * get for the whole roster, and the one a new assistant is created on.
   */
  capabilities: (botId?: string) => Promise<Capabilities>;
  canonicalSubmit?: (botId?: string) => Promise<boolean>;
  listBots: (options?: { lean?: boolean }) => Promise<Bot[]>;
  botDetail?: (botId: string) => Promise<Bot>;
  watchRoster?: (changed: () => void) => () => void;
  saveBot: (input: BotInput, id?: string) => Promise<Bot>;
  /** Opaque for the lifetime of one assistant, even when a later one reuses its ID. */
  botLifetime?: (id: string) => string | undefined;
  deleteBot: (id: string) => Promise<void>;
  /**
   * Interrupts the assistant's running turn. Refuses with a 409 when no run is open, or,
   * with `runId`, when the open run is another one.
   */
  stop: (botId: string, runId?: string) => Promise<void>;
  /** A Realtime client secret for live Talk. */
  realtimeSession?: (input: RealtimeSessionInput) => Promise<TalkSession>;
  conversation: (botId: string, options?: ConversationOptions) => Promise<Conversation>;
  /**
   * The saved message that holds a tool call, whole. `messageId` names that message when the call's ID
   * repeats across turns. Without it, `GET /bots/:id/tool-calls/:callId` reads the whole history.
   */
  toolCallMessage?: (
    botId: string,
    callId: string,
    messageId?: string,
  ) => Promise<Message | undefined>;
  /**
   * An inflight notice patches live state; an omitted kind means refetch. Unsubscribe with the returned function.
   */
  watch?: (botId: string, changed: ConversationListener) => () => void;
  /** The live reply, built only on what a client's conversation read stored, for `?inflight=1` and `?inflight=2`. */
  inflight?: (botId: string) => Inflight | undefined;
  /**
   * The live reply with the running turn's saved messages, for `?inflight=3`, built on the latest client read
   * or turn read (see `followTurns`).
   */
  turn?: (botId: string) => LiveTurn | undefined;
  /**
   * Keeps the running turn readable for `turn` while the returned function is not called.
   */
  followTurns?: (botId: string, restored: () => void) => () => void;
  submit: (input: Submission) => Promise<SubmissionReceipt>;
  /** `botId` names the assistant the request was sent to, when the caller knows it. */
  lookupSubmission: (requestId: string, botId?: string) => Promise<SubmissionReceipt | null>;
  steer: (input: Submission) => Promise<SubmissionReceipt>;
  answerRequest: (botId: string, id: string, answers: Record<string, string>) => Promise<void>;
  /**
   * A person asked for the next queued message now. Sends it when the assistant is idle, past any
   * pause; does nothing while a reply runs.
   */
  sendQueued: (botId: string) => Promise<void>;
  upload: (botId: string, input: AttachmentInput) => Promise<FileRef>;
  /**
   * The body never yields more than maxBytes; a larger file is refused with file_too_large. `botId` is the assistant
   * the ID's signature names (see `fileBotId`), when the caller already checked it.
   */
  download: (id: string, maxBytes: number, botId?: string) => Promise<DownloadedFile>;
  /** The assistant a file ID belongs to, only when its signature is genuine. */
  fileBotId?: (id: string) => string | undefined;
  skills: (botId: string) => Promise<Skill[]>;
  setSkills: (botId: string, ids: string[]) => Promise<void>;
  routines: (botId?: string) => Promise<Routine[]>;
  saveRoutine: (
    input: Omit<Routine, "id">,
    id?: string,
    context?: RoutineSaveContext,
  ) => Promise<Routine>;
  deleteRoutine: (id: string, botId: string) => Promise<void>;
  /** Events after `cursor` from one event source (see `eventSources`), the default runtime without one. */
  discoverEvents: (cursor: string, source?: string) => Promise<RuntimeDiscovery>;
  eventSources?: () => string[];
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

export interface Message {
  /** Whether this person's message joined the task that was already running. */
  steered?: boolean;
  /**
   * An assistant message that is a progress line, such as "I'll check the forecast first", written
   * before it used tools. It is the assistant talking, but never the answer: it is not a reply to
   * read aloud, copy, notify about or count as unread. Absent on every other message.
   */
  interim?: boolean;
}
export type AdmissionTurn = "started" | "queued" | "joined" | "none" | "unknown";
export interface SubmissionReceipt {
  /** Whether this message joined the running task. */
  steered?: boolean;
  turn?: AdmissionTurn;
  admittedVersion?: string;
}
