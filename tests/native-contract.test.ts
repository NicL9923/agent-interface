import { hash } from "../src/server/auth.js";
import type { SignedInDevice } from "../src/shared/sessions.js";
import { SESSION_MAX_AGE_MS } from "../src/shared/session.js";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { fileSigner } from "../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessDriverId,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../src/server/harness/driver.js";
import type { NativeComputerService } from "../src/server/harness/native-computer.js";
import { createGoogleConnections } from "../src/server/google/connections.js";
import { createHarnessRuntime, type HarnessVoiceDelegate } from "../src/server/harness/runtime.js";
import { fakeGoogle, GOOGLE_CLIENT } from "./helpers/fake-google.js";
import type { ProviderAccountsService } from "../src/server/provider-accounts.js";
import { Store } from "../src/server/store.js";
import { routeParts, type ApiRoute } from "../src/shared/api.js";
import { buildBrainDumpPrompt } from "../src/shared/brain-dump.js";
import type { ComputerStatus } from "../src/shared/computer.js";
import type {
  IntegrationCatalog,
  IntegrationConnection,
  IntegrationFlow,
} from "../src/shared/integrations.js";
import type {
  ProviderAccountsOverview,
  ProviderUpdateResult,
} from "../src/shared/provider-accounts.js";
import type {
  Avatar,
  FileRef,
  Message,
  ModelProvider,
  Preferences,
  Routine,
  Runtime,
  RuntimeEvent,
  ToolCall,
} from "../src/shared/types.js";
import type { VoiceTranscript } from "../src/shared/voice.js";
import { requireSecondLoopback, SECOND_LOOPBACK } from "./helpers/loopback.js";

// The iOS app decodes these responses. Every optional field the app reads is populated, so a
// renamed or retyped field changes a committed fixture and the Swift decoding test sees it.
const directory = fileURLToPath(new URL("../ios/AgentInterfaceTests/Contract/", import.meta.url));
const instruction =
  "If the API change is intended, run `UPDATE_CONTRACT=1 pnpm exec vitest run tests/native-contract.test.ts`, commit the fixtures, update the Swift types and ios/AgentInterfaceTests/ContractFixtureTests.swift, then run the iOS contract tests on the Mac mini: `bash .agents/tools/validate-ios.sh SIMULATOR_UUID test -only-testing:AgentInterfaceTests/ContractFixtureTests`.";
const now = "2026-10-01T12:00:00.000Z";
const origin = "http://127.0.0.1:3000";
const at = (time: string) => `2026-10-01T${time}:00.000Z`;
const currentOsUser = userInfo().username;

// Request IDs this test chooses stay readable; any other UUID is server-generated and normalized.
const ids = {
  submission: "3f1c2a4e-8b7d-4c6e-9a5f-1d2e3c4b5a69",
  gardenSubmission: "2e0b1a3d-7a6c-4b5d-8e4f-0c1d2e3f4a58",
  steer: "6b4d2f0e-9c8a-4d7b-9e6f-1a2b3c4d5e67",
  talkAsk: "8c7d6e5f-4a3b-4c2d-8e1f-9a8b7c6d5e4f",
  run: "7d9e0f1a-2b3c-4d5e-8f60-718293a4b5c6",
  group: "c0ffee00-1234-4abc-8def-0123456789ab",
  groupUpdate: "d1e2f3a4-5678-4bcd-9efa-123456789abc",
  groupMessage: "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9",
  groupStop: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  groupContext: "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e",
  queueItem: "4d3c2b1a-7f6e-4d5c-8b9a-0f1e2d3c4b5a",
  queueItemSecond: "5e4d3c2b-8a7f-4e6d-9c0b-1a2f3e4d5c6b",
};
const ourIds = new Set(Object.values(ids));

type ApiRouteExemption =
  | "web-only"
  | "void-action"
  | "sse-stream"
  | "binary-or-html"
  | "auth-redirect"
  | "external-provider";

type ApiRouteContractEntry = { fixture: string } | { exempt: ApiRouteExemption };

/**
 * Exhaustive manifest of every JSON route in `ApiRoutes` (`src/shared/api.ts`).
 * Adding a new route to `ApiRoutes` fails typecheck until it is mapped to a committed iOS
 * contract fixture or explicitly exempted with an accurate reason.
 */
const apiRouteManifest = {
  "GET /lists": { fixture: "lists" },
  "POST /lists": { fixture: "list-create" },
  "DELETE /lists/:id": { fixture: "list-delete" },
  "POST /lists/:id/restore": { fixture: "list-restore" },
  "POST /lists/:id/items": { fixture: "list-add" },
  "PATCH /lists/:id/items/:itemId": { fixture: "list-check" },
  "DELETE /lists/:id/items/:itemId": { fixture: "list-remove" },
  "POST /lists/:id/clear": { fixture: "list-clear" },
  "POST /lists/:id/items/restore": { fixture: "list-items-restore" },
  "GET /reminders": { fixture: "reminders" },
  "POST /reminders": { fixture: "reminder-create" },
  "POST /reminders/:id/snooze": { fixture: "reminder-snooze" },
  "POST /reminders/:id/done": { fixture: "reminder-done" },
  "POST /reminders/:id/cancel": { fixture: "reminder-cancel" },
  "POST /reminders/:id/restore": { fixture: "reminder-restore" },
  "GET /today": { fixture: "today" },
  "PUT /today/reviewed": { fixture: "today-reviewed" },
  "PUT /today/seen": { fixture: "today-seen" },
  "GET /search": { fixture: "search" },
  "GET /bots/:botId/history/:sessionId": { fixture: "history" },
  "GET /bots/:botId/history/:sessionId/saved": { fixture: "saved-replies" },
  "GET /saved": { fixture: "saved" },
  "POST /saved": { fixture: "saved-session" },
  "DELETE /saved/:id": { exempt: "void-action" },
  "GET /automations": { fixture: "automations" },
  "GET /usage/accounts": { fixture: "usage-accounts" },
  "PUT /usage/background-limit": { exempt: "void-action" },
  "GET /bots/:id/memory": { fixture: "memory" },
  "PUT /bots/:id/memory/:target": { exempt: "web-only" },
  "PATCH /bots/:id/memory/:target": { fixture: "memory-save" },
  "DELETE /bots/:id/memory/:target": { fixture: "memory-delete" },
  "GET /routines": { fixture: "routines" },
  "POST /routines": { fixture: "routine-create" },
  "PUT /routines/:id": { fixture: "routine-save" },
  "DELETE /routines/:id": { exempt: "void-action" },
  "PATCH /routines/:id/state": { exempt: "void-action" },
  "POST /routines/:id/stop": { fixture: "routine-stop" },
  "GET /routines/templates": { fixture: "routine-templates" },
  "POST /routines/preview": { fixture: "routine-preview" },
  "POST /routines/:id/run": { fixture: "routine-run" },
  "GET /routines/:id/runs/:requestId": { fixture: "routine-run-receipt" },
  "GET /bots/:botId/routines/:routineId/results": { fixture: "routine-results" },
  "GET /bots/:botId/routines/:routineId/results/:resultId": { fixture: "routine-output" },
  "GET /bots/:botId/routine-runs": { fixture: "routine-runs" },
  "GET /bots/:id/messages/:messageId/cards/:cardId/state": { fixture: "card-state" },
  "PUT /bots/:id/messages/:messageId/cards/:cardId/state": { fixture: "card-state-save" },
  "GET /bootstrap": { fixture: "bootstrap" },
  "POST /connection/retry": { fixture: "connection-retry" },
  "PATCH /preferences": { fixture: "preferences" },
  "PUT /preferences/models": { fixture: "preferences-models" },
  "PUT /preferences/main": { fixture: "preferences-main" },
  "PUT /preferences/check-ins": { fixture: "preferences-check-ins" },
  "PUT /preferences/morning-brief": { fixture: "preferences-morning-brief" },
  "GET /models": { fixture: "models" },
  "GET /provider-accounts": { fixture: "provider-accounts" },
  "POST /provider-accounts": { exempt: "external-provider" },
  "PATCH /provider-accounts/:id": { exempt: "external-provider" },
  "DELETE /provider-accounts/:id": { exempt: "void-action" },
  "POST /provider-accounts/:id/check": { exempt: "external-provider" },
  "POST /provider-accounts/:id/sign-in": { exempt: "external-provider" },
  "POST /provider-accounts/:id/sign-out": { exempt: "external-provider" },
  "POST /provider-accounts/providers/:harness/update": { fixture: "provider-update" },
  "GET /provider-accounts/flows/:flowId": { exempt: "external-provider" },
  "DELETE /provider-accounts/flows/:flowId": { exempt: "external-provider" },
  "POST /provider-accounts/flows/:flowId/code": { exempt: "external-provider" },
  "POST /client-errors": { exempt: "void-action" },
  "GET /bots": { exempt: "web-only" },
  "POST /bots": { fixture: "bot-create" },
  "GET /bots/:id": { fixture: "bot-detail" },
  "PATCH /bots/:id": { fixture: "bot-update" },
  "DELETE /bots/:id": { exempt: "void-action" },
  "PUT /bots/:id/avatar": { fixture: "bot-avatar" },
  "PUT /bots/:id/voice": { fixture: "bot-voice" },
  "POST /bots/:id/talk/session": { fixture: "talk-session" },
  "POST /bots/:id/talk/ask": { fixture: "talk-ask" },
  "GET /bots/:id/inference": { fixture: "bot-inference" },
  "PATCH /bots/:id/inference": { fixture: "bot-inference-save" },
  "GET /bots/:id/skills": { fixture: "bot-skills" },
  "PUT /bots/:id/skills": { exempt: "void-action" },
  "GET /bots/:id/conversation": { fixture: "conversation" },
  "GET /bots/:id/tool-calls/:callId": { fixture: "tool-call" },
  "GET /bots/:id/files": { fixture: "bot-files" },
  "POST /bots/:id/messages": { fixture: "message-submit" },
  "GET /bots/:id/queue": { fixture: "queue" },
  "PATCH /bots/:id/queue/:itemId": { fixture: "queue-edit" },
  "POST /bots/:id/queue/:itemId/reorder": { fixture: "queue-reorder" },
  "POST /bots/:id/queue/:itemId/send-now": { fixture: "queue-send-now" },
  "DELETE /bots/:id/queue/:itemId": { fixture: "queue-cancel" },
  "GET /bots/:id/learning": { fixture: "learning" },
  "GET /bots/:id/learning/revisions": { fixture: "learning-revisions" },
  "PUT /bots/:id/learning/settings": { fixture: "learning-settings" },
  "POST /bots/:id/learning/proposals/:revisionId/approve": { fixture: "learning-approve" },
  "POST /bots/:id/learning/proposals/:revisionId/reject": { fixture: "learning-reject" },
  "POST /bots/:id/learning/revisions/:revisionId/undo": { fixture: "learning-undo" },
  "POST /bots/:id/steer": { fixture: "message-steer" },
  "GET /submissions/:id": { fixture: "submission" },
  "POST /bots/:id/requests/:approvalId": { exempt: "void-action" },
  "POST /bots/:id/stop": { exempt: "void-action" },
  "GET /bots/:id/draft": { fixture: "bot-draft" },
  "PUT /bots/:id/draft": { fixture: "bot-draft-save" },
  "GET /bots/:id/read-position": { exempt: "web-only" },
  "PUT /bots/:id/read-position": { fixture: "bot-read-position" },
  "PUT /bots/:id/presence": { fixture: "bot-presence" },
  "POST /bots/:id/uploads": { fixture: "bot-upload" },
  "PUT /bots/:id/uploads": { fixture: "bot-upload-chunk" },
  "POST /push/subscriptions/status": { exempt: "web-only" },
  "POST /push/subscriptions": { exempt: "web-only" },
  "PUT /devices/activity": { fixture: "device-activity" },
  "DELETE /push/subscriptions": { exempt: "web-only" },
  "POST /push/test": { exempt: "web-only" },
  "GET /native/routes": { fixture: "native-routes" },
  "GET /native/push/config": { fixture: "push-config" },
  "PUT /native/push/device": { exempt: "void-action" },
  "DELETE /native/push/device": { exempt: "void-action" },
  "GET /mac/devices": { fixture: "mac-devices" },
  "DELETE /mac/devices/:id": { exempt: "void-action" },
  "GET /native/live-activity": { fixture: "live-activity" },
  "PUT /native/live-activity": { fixture: "live-activity-register" },
  "DELETE /native/live-activity": { exempt: "void-action" },
  "PUT /native/live-activity/start": { exempt: "void-action" },
  "DELETE /native/live-activity/start": { exempt: "void-action" },
  "POST /native/push/test": { fixture: "push-test" },
  "POST /bots/:id/voice/speak": { fixture: "voice-speak" },
  "GET /computer": { fixture: "computer" },
  "POST /computer/desktop": { fixture: "computer-desktop" },
  "POST /computer/control": { fixture: "computer-control" },
  "POST /computer/terminal": { exempt: "external-provider" },
  "POST /computer/terminal/end": { exempt: "void-action" },
  "POST /bots/:id/computer-handoffs/:requestId": { fixture: "computer-handoff" },
  "GET /google": { fixture: "google" },
  "PUT /google/client": { fixture: "google-client-save" },
  "DELETE /google/client": { fixture: "google-client-remove" },
  "POST /google/:service/connect": { fixture: "google-connect" },
  "POST /google/:service/disconnect": { fixture: "google-disconnect" },
  "POST /google/finish": { fixture: "google-finish" },
  "GET /integrations": { fixture: "integrations" },
  "POST /integrations/:id/check": { fixture: "integration-check" },
  "POST /integrations/:id/connect": { fixture: "integration-connect" },
  "POST /integrations/:id/disconnect": { fixture: "integration-disconnect" },
  "POST /integrations/mcp": { fixture: "integration-mcp" },
  "GET /integrations/flows/:flowId": { fixture: "integration-flow" },
  "DELETE /integrations/flows/:flowId": { fixture: "integration-flow-cancel" },
  "POST /integrations/flows/:flowId/callback": { fixture: "integration-callback" },
  "GET /groups": { fixture: "groups" },
  "POST /groups": { fixture: "group-create" },
  "GET /groups/:roomId": { fixture: "group-state" },
  "GET /groups/:roomId/log": { fixture: "group-log" },
  "POST /groups/:roomId/messages": { fixture: "group-message" },
  "POST /groups/:roomId/stop": { fixture: "group-stop" },
  "POST /groups/:roomId/context": { fixture: "group-context" },
  "PATCH /groups/:roomId": { fixture: "group-update" },
  "DELETE /groups/:roomId": { fixture: "group-archive" },
  "GET /bots/:id/vault": { fixture: "vault" },
  "POST /bots/:id/vault/logins": { fixture: "vault-login-add" },
  "PATCH /bots/:id/vault/logins/:itemId": { fixture: "vault-login-update" },
  "DELETE /bots/:id/vault/logins/:itemId": { fixture: "vault-login-remove" },
  "POST /bots/:id/vault/secrets": { fixture: "vault-secret-add" },
  "DELETE /bots/:id/vault/secrets/:name": { fixture: "vault-secret-remove" },
  "POST /bots/:id/secure-requests/:requestId": { fixture: "vault-secure-answer" },
  "GET /tasks": { fixture: "tasks" },
  "POST /tasks": { fixture: "task-create" },
  "PATCH /tasks/:id": { fixture: "task-update" },
  "DELETE /tasks/:id": { exempt: "void-action" },
  "GET /confirmations": { fixture: "confirmations" },
  "POST /bots/:id/confirmations/:confirmationId": { fixture: "confirmation-decide" },
  "GET /deliverables": { fixture: "deliverables" },
  "GET /channels": { fixture: "channels" },
  "POST /channels": { fixture: "channel-create" },
  "GET /sessions": { fixture: "sessions" },
  "DELETE /sessions/:id": { exempt: "void-action" },
  "POST /sessions/sign-out-others": { fixture: "sessions-sign-out-others" },
} satisfies Record<ApiRoute, ApiRouteContractEntry>;

const generated = {
  id: "plan.signature",
  name: "dinner-plan.pdf",
  mime: "application/pdf",
  size: 18432,
  url: "/api/files/plan.signature",
} satisfies FileRef;
const attached = {
  id: "pantry.signature",
  name: "pantry.txt",
  mime: "text/plain",
  size: 120,
  url: "/api/files/pantry.signature",
} satisfies FileRef;
const portrait = {
  id: "portrait.signature",
  name: "portrait.png",
  mime: "image/png",
  size: 52000,
  url: "/api/files/portrait.signature",
} satisfies FileRef;

const householdAvatar = {
  mode: "geometric",
  shape: "pebble",
  color: "#00BCA6",
  eyes: "oval",
  accessory: "glasses",
  eyeWidth: 1.1,
  eyeHeight: 0.9,
  eyeSpacing: 1.2,
  finish: "duotone",
  accentColor: "#38D6C4",
  pattern: "blush",
  mouth: "smile",
  eyeColor: "#FFF9EE",
  headwear: "sprout",
  eyewear: "glasses",
  flair: "sparkles",
  vibe: "lively",
} satisfies Avatar;
const gardenAvatar = {
  mode: "geometric",
  shape: "fox",
  color: "#FF9800",
  eyes: "round",
  accessory: "hat",
  eyeWidth: 1,
  eyeHeight: 1,
  eyeSpacing: 1,
} satisfies Avatar;
const archiveAvatar = {
  mode: "portrait",
  src: portrait.url,
  origin: "generated",
} satisfies Avatar;

const cards = {
  version: 1,
  cards: [
    {
      id: "groceries",
      type: "checklist",
      title: "Groceries",
      items: [
        { id: "milk", text: "Milk" },
        { id: "basil", text: "Basil" },
      ],
    },
  ],
};
// Long enough that a read asking for previews (`compactTools=1`) sends a preview of the result.
const searchResult = JSON.stringify({
  ok: true,
  url: "https://recipes.example.test",
  snippet: "Five easy vegetarian dinners for a busy week. ".repeat(14).trim(),
});
const searchCall = {
  id: "call-search",
  name: "web_search",
  arguments: '{"query":"easy dinners"}',
  status: "completed",
  result: searchResult,
  startedAt: at("11:01"),
  completedAt: at("11:02"),
} satisfies ToolCall;
const seededMessages = [
  {
    id: "message-user",
    runId: "run-dinner",
    role: "user",
    text: "Plan five dinners",
    createdAt: at("11:00"),
    files: [attached],
    sender: { id: "local-one", name: "Local member one" },
  },
  {
    id: "message-tool",
    runId: "run-dinner",
    role: "tool",
    text: "",
    toolName: "web_search",
    toolCall: searchCall,
  },
  {
    id: "message-assistant",
    runId: "run-dinner",
    role: "assistant",
    text: "Here are five dinners.\n\n```agent-ui\n" + JSON.stringify(cards) + "\n```",
    createdAt: at("11:05"),
    reasoning: "Balanced the week around the pantry list.",
    files: [generated],
  },
  {
    id: "message-steer",
    runId: "run-dinner",
    role: "user",
    text: "Keep it vegetarian",
    createdAt: at("11:06"),
    steered: true,
  },
  {
    id: "message-progress",
    runId: "run-dinner",
    role: "assistant",
    text: "I'll check the menu for meat first.",
    createdAt: at("11:07"),
    interim: true,
  },
] satisfies Message[];

const preferences = {
  presentation: "advanced",
  theme: "dark",
  favorites: ["household"],
  modelFavorites: [{ provider: "anthropic", model: "claude-sonnet" }],
  defaultBotId: "household",
  sections: [{ id: "home", name: "Home", botIds: ["household", "garden"] }],
  followBots: ["household"],
  startPage: "today",
  chatStyle: "classic",
  ownBubble: "solid",
  notifications: {
    timezone: "America/Chicago",
    quietStart: "22:00",
    quietEnd: "07:00",
    batchMinutes: 15,
  },
} satisfies Preferences;

const integrationConnection = {
  id: "google-calendar",
  name: "Google Calendar",
  category: "productivity",
  owner: "WildBots",
  profile: "household",
  account: "one@example.test",
  status: "connected",
  detail: "Reads the family calendar.",
  checkedAt: at("11:00"),
  capabilities: ["calendar.read"],
  botIds: ["household"],
  actions: { connect: true, check: true, disconnect: true },
  permissions: [
    { id: "calendar.read", name: "Read calendars", granted: true },
    { id: "calendar.write", name: "Change events", granted: false },
    { id: "contacts", name: "Contacts", granted: null },
  ],
  setup: [
    {
      key: "calendar",
      label: "Calendar",
      kind: "text",
      required: true,
      defaultValue: "primary",
      options: [{ value: "primary", label: "Primary" }],
    },
    { key: "token", label: "Token", kind: "secret", required: false },
  ],
} satisfies IntegrationConnection;
const integrationsCatalog = {
  profile: "household",
  canManage: false,
  connections: [
    integrationConnection,
    {
      id: "key:openai",
      name: "OpenAI",
      category: "providers",
      owner: "Household",
      profile: "household",
      scope: "household",
      fallback: "host_env",
      status: "connected",
      detail: "Encrypted key saved in household vault.",
      uses: "OPENAI_API_KEY",
      permissions: [],
      actions: { connect: true, check: true, disconnect: true },
      setup: [{ key: "api_key", label: "OpenAI API key", kind: "secret", required: true }],
      capabilities: ["Models"],
      botIds: ["household", "garden"],
    },
  ],
} satisfies IntegrationCatalog;
const integrationFlow = {
  kind: "redirect",
  status: "pending",
  flowId: "flow_a1b2c3d4e5f6g7h8i9j0",
  url: "https://accounts.example.test/o/oauth2/auth?state=fixture",
  userCode: "WXYZ-1234",
  message: "Finish signing in with Google.",
  expiresAt: at("12:10"),
  callbackInput: true,
} satisfies IntegrationFlow;
const voiceTranscript = {
  text: " Add basil to the list. ",
  provider: "whisper",
} satisfies VoiceTranscript;

class FakeSession implements HarnessSession {
  private listener?: (event: HarnessEvent) => void;
  readonly providerSessionId: string;
  readonly turns: HarnessTurnInput[] = [];
  readonly steers: HarnessTurnInput[] = [];
  readonly answers: { requestId: string; answers: Record<string, string> }[] = [];
  readonly interrupts: (string | undefined)[] = [];
  closed = false;

  constructor(
    readonly id: string,
    supportsSteering: boolean,
    private readonly onTurn?: (session: FakeSession, input: HarnessTurnInput) => void,
  ) {
    this.providerSessionId = `provider-${id}`;
    if (supportsSteering) {
      this.steer = async (input) => {
        this.steers.push(input);
      };
    }
  }

  steer?: (input: HarnessTurnInput) => Promise<void>;

  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    return () => {
      delete this.listener;
    };
  }

  emit(event: HarnessEvent) {
    if (!this.listener) throw new Error("No harness event listener.");
    this.listener(event);
  }

  async startTurn(input: HarnessTurnInput) {
    this.turns.push(input);
    this.emit({ type: "turn.started", turnId: input.turnId });
    this.onTurn?.(this, input);
  }

  async answerQuestion(requestId: string, answers: Record<string, string>) {
    this.answers.push({ requestId, answers });
  }

  async interrupt(turnId?: string) {
    this.interrupts.push(turnId);
  }

  async close() {
    this.closed = true;
  }
}

class FakeDriver implements HarnessDriver {
  readonly capabilities;
  readonly opened: { spec: HarnessSessionSpec; session: FakeSession }[] = [];
  private readonly turnWaiters = new Map<string, (session: FakeSession) => void>();
  onTurn?:
    | ((spec: HarnessSessionSpec, session: FakeSession, input: HarnessTurnInput) => void)
    | undefined;

  constructor(
    readonly id: HarnessDriverId,
    readonly displayName: string,
    nativeSteering: boolean,
    private readonly catalog: ModelProvider[],
  ) {
    this.capabilities = {
      nativeSteering,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: nativeSteering,
    };
  }

  waitForTurn(turnId: string | undefined): Promise<FakeSession> {
    if (!turnId) return Promise.reject(new Error("Missing turnId"));
    const existing = this.opened.find(({ session }) =>
      session.turns.some((turn) => turn.turnId === turnId),
    )?.session;
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      this.turnWaiters.set(turnId, resolve);
    });
  }

  async probe() {
    return { available: true };
  }

  async listModels(): Promise<ModelProvider[]> {
    return structuredClone(this.catalog);
  }

  async openSession(spec: HarnessSessionSpec) {
    const session = new FakeSession(
      spec.sessionKey,
      this.capabilities.nativeSteering,
      (s, input) => {
        const waiter = this.turnWaiters.get(input.turnId);
        if (waiter) {
          this.turnWaiters.delete(input.turnId);
          waiter(s);
        }
        this.onTurn?.(spec, s, input);
      },
    );
    this.opened.push({ spec, session });
    return session;
  }
}

function strictFakeDriver(driver: FakeDriver): HarnessDriver {
  return new Proxy(driver, {
    get(target, prop, receiver) {
      if (prop === "then") return undefined;
      if (prop in target) {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      if (prop === "invalidateModels" || prop === "close") return undefined;
      throw new Error(`Unexpected HarnessDriver call in contract test: ${String(prop)}`);
    },
  });
}

function createFakeComputerService(): NativeComputerService {
  let control: ComputerStatus["control"] = { kind: "bot", botId: "garden", name: "Garden" };
  const status = (): ComputerStatus => ({
    available: true,
    running: true,
    browserReady: true,
    label: "Household computer",
    control,
    terminal: { available: false, target: "" },
  });
  const impl = {
    enabled: true,
    async computerRequest(input: Parameters<NativeComputerService["computerRequest"]>[0]) {
      switch (input.action) {
        case "status":
          return status();
        case "observe":
          return {
            ticket: "desktop-ticket-fixture",
            path: "/api/display/ws",
            viewerId: input.viewerId ?? "viewer_contractFixture01",
          };
        case "take":
          control = {
            kind: "human",
            name: input.actorName ?? "Household member",
            mine: true,
            viewerId: input.viewerId,
          };
          return status();
        case "release":
          control = { kind: "idle" };
          return status();
        case "handoff":
          return { status: "ok" as const };
      }
    },
    listHandoffs: () => [],
    cancelHandoffs: () => {},
    close: async () => {},
  };
  return new Proxy(impl, {
    get(target, prop) {
      if (prop === "connectComputerDisplay") {
        return () => {
          throw new Error("Unexpected connectComputerDisplay call in contract test");
        };
      }
      if (prop in target) return target[prop as keyof typeof target];
      throw new Error(`Unexpected NativeComputerService call in contract test: ${String(prop)}`);
    },
  }) as unknown as NativeComputerService;
}

const embeddedUuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const vaultLoginPattern = /\bvault_[0-9a-f]{12}\b/g;
const secureRequestPattern = /\bsr_[0-9a-f]{16}\b/g;
const signedFilePattern = /v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const sha256Pattern = /^[a-f0-9]{64}$/;

/** Replaces values that differ per run. The frozen clock already fixes server timestamps. */
function normalize(
  value: unknown,
  seen = {
    uuid: new Map<string, string>(),
    vault: new Map<string, string>(),
    secure: new Map<string, string>(),
    file: new Map<string, string>(),
    hash: new Map<string, string>(),
  },
): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, seen));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        ["token", "csrfToken", "formKey"].includes(key) && typeof item === "string"
          ? `normalized-${key}`
          : normalize(item, seen),
      ]),
    );
  if (typeof value === "string") {
    if (sha256Pattern.test(value)) {
      if (!seen.hash.has(value)) seen.hash.set(value, String(seen.hash.size + 1).padStart(64, "0"));
      return seen.hash.get(value)!;
    }
    let text = value.replace(embeddedUuid, (match) => {
      const lower = match.toLowerCase();
      if (ourIds.has(lower)) return match;
      if (!seen.uuid.has(lower))
        seen.uuid.set(
          lower,
          `00000000-0000-4000-8000-${String(seen.uuid.size + 1).padStart(12, "0")}`,
        );
      return seen.uuid.get(lower)!;
    });
    text = text.replace(vaultLoginPattern, (match) => {
      if (!seen.vault.has(match))
        seen.vault.set(match, `vault_${String(seen.vault.size + 1).padStart(12, "0")}`);
      return seen.vault.get(match)!;
    });
    text = text.replace(secureRequestPattern, (match) => {
      if (!seen.secure.has(match))
        seen.secure.set(match, `sr_${String(seen.secure.size + 1).padStart(16, "0")}`);
      return seen.secure.get(match)!;
    });
    text = text.replace(signedFilePattern, (match) => {
      if (!seen.file.has(match)) seen.file.set(match, `v2.normalized.upload.${seen.file.size + 1}`);
      return seen.file.get(match)!;
    });
    text = text.replace(/ticket=[A-Za-z0-9_-]{20,}/g, "ticket=normalized-ticket");
    return text;
  }
  return value;
}

function multipart(field: string, name: string, mime: string, body: string) {
  const boundary = "AgentInterfaceContract";
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n${body}\r\n--${boundary}--\r\n`,
  };
}

async function waitUntil(check: () => Promise<boolean> | boolean, message: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for: ${message}`);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps the server responses the iOS app decodes in sync with the committed contract fixtures", async () => {
  await requireSecondLoopback();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
  const defaultDateTimeOptions = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
  }).resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue(
    defaultDateTimeOptions,
  );

  const config = loadConfig({
    LOCAL_DEV_AUTH: "true",
    APP_DATABASE: ":memory:",
    MAC_LINK_KEY: "m".repeat(43),
  });
  config.apns = {
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    topic: "dev.agentinterface.ios",
    privateKeyFile: "unused-by-contract-test",
    environment: "sandbox",
  };
  config.nativeApp = { latestBuild: 12, updateUrl: "https://testflight.apple.com/join/CONTRACT" };
  const tlsDirectory = mkdtempSync(join(tmpdir(), "contract-direct-"));
  const workspaceDir = mkdtempSync(join(tmpdir(), "contract-harness-"));
  config.directRoutes = { kinds: ["lan", "tailnet"], port: 0, stateDirectory: tlsDirectory };

  const store = new Store(":memory:");
  const files = fileSigner(store.files.fileKeys());

  const claudeRaw = new FakeDriver("claude-code", "Claude Code", false, [
    {
      id: "anthropic",
      name: "Anthropic",
      aliases: ["claude"],
      authenticated: true,
      warning: "Usage is billed to the household account.",
      models: [
        {
          id: "claude-sonnet",
          name: "Claude Sonnet",
          available: true,
          reasoning: { levels: ["none", "low", "medium", "high"], default: "medium" },
        },
        { id: "claude-opus", name: "Claude Opus", available: false },
      ],
    },
  ]);
  const codexRaw = new FakeDriver("codex", "Codex", true, [
    {
      id: "openai",
      name: "OpenAI",
      aliases: ["codex"],
      authenticated: true,
      models: [
        {
          id: "gpt-mini",
          name: "GPT Mini",
          available: true,
          reasoning: { levels: ["none", "low", "medium", "high"], default: "medium" },
          speeds: { tiers: ["normal", "fast"], default: "normal" },
        },
      ],
    },
  ]);

  // Out-of-process external voice provider (OpenAI Realtime / Whisper / TTS).
  const voice: HarnessVoiceDelegate = {
    liveVoice: async () => ({ supported: true }),
    realtimeSession: async (input) => ({
      clientSecret: "ek_contract_fixture",
      expiresAt: 1790856600,
      model: "gpt-realtime",
      voice: input.voice,
      provider: "openai",
    }),
    transcribeVoice: async () => voiceTranscript,
    synthesizeVoice: async () => ({
      data: Buffer.from("fixture-spoken-audio"),
      mime: "audio/mpeg",
    }),
  };

  // Out-of-process external desktop display service (Xtigervnc / Chrome CDP).
  const computer = createFakeComputerService();

  const harnessRuntime = createHarnessRuntime({
    store,
    drivers: {
      "claude-code": strictFakeDriver(claudeRaw),
      codex: strictFakeDriver(codexRaw),
    },
    workspaceRoot: join(workspaceDir, "workspaces"),
    files,
    defaultMcpServers: (bot) =>
      bot.id === "household" ? [{ name: "calendar", transport: "stdio", command: "true" }] : [],
    now: () => Date.now(),
    autoStart: false,
    startScheduler: false,
    backgroundMaintenance: false,
    voice,
    computer,
  });

  // Dedicated degraded-bot state only for `archive` during multi-bot overview/search/automations
  // reads, plus external OAuth/MCP integration provider stub (no live network/host-env probes).
  let simulateArchiveOffline = false;
  const archiveOffline = () =>
    Object.assign(new Error("The Archive assistant runtime is unavailable."), { statusCode: 503 });

  const runtime: Runtime = new Proxy(harnessRuntime, {
    get(target, prop, receiver) {
      if (prop === "conversation") {
        return async (botId: string, options?: Parameters<Runtime["conversation"]>[1]) => {
          if (simulateArchiveOffline && botId === "archive") throw archiveOffline();
          return target.conversation(botId, options);
        };
      }
      if (prop === "searchTranscripts") {
        return async (...args: Parameters<typeof target.searchTranscripts>) => {
          // The batch fails first. The single-assistant retry below identifies the offline bot.
          if (simulateArchiveOffline && args[0].includes("archive")) throw archiveOffline();
          return target.searchTranscripts(...args);
        };
      }
      if (prop === "experienceRequest") {
        return async (input: Parameters<NonNullable<Runtime["experienceRequest"]>>[0]) => {
          if (
            simulateArchiveOffline &&
            input.profile === "archive" &&
            (input.operation === "search" || input.operation === "usage")
          ) {
            throw archiveOffline();
          }
          return target.experienceRequest(input);
        };
      }
      if (prop === "integrationRequest") {
        return async (input: Parameters<NonNullable<Runtime["integrationRequest"]>>[0]) => {
          switch (input.operation) {
            case "list":
              return integrationsCatalog;
            case "check":
            case "add_mcp":
              return integrationConnection;
            case "disconnect":
              return { ...integrationConnection, status: "not_connected" as const };
            case "cancel":
              return { ...integrationFlow, status: "cancelled" as const };
            default:
              return integrationFlow;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const providerOverview = {
    canManageHousehold: true,
    accounts: [
      {
        id: "cred-codex-1",
        label: "Household Codex",
        vendor: "openai",
        harnesses: ["codex"],
        source: "cli_login",
        useHostHome: true,
        scope: "household",
        mine: true,
        state: "connected",
        detail: "Signed in on host.",
        accountLabel: "one@localhost.invalid",
        checkedAt: now,
        usedBy: 2,
        canManage: true,
      },
    ],
    methods: [
      {
        harness: "codex",
        displayName: "Codex",
        vendor: "openai",
        cliAvailable: true,
        cliVersion: "0.119.0",
        sources: ["cli_login", "stored_key", "host_env"],
        defaultEnvVar: "OPENAI_API_KEY",
        hostLoginDetected: true,
        hostLoginLabel: "one@localhost.invalid",
        update: {
          latestVersion: "0.120.0",
          updateAvailable: true,
          canUpdate: true,
          state: "idle",
          message: "Update available: v0.120.0",
        },
      },
      {
        harness: "claude-code",
        displayName: "Claude Code",
        vendor: "anthropic",
        cliAvailable: true,
        cliVersion: "2.1.50",
        sources: ["cli_login", "stored_key", "host_env"],
        defaultEnvVar: "ANTHROPIC_API_KEY",
        update: {
          latestVersion: "2.1.50",
          updateAvailable: false,
          canUpdate: false,
          state: "idle",
        },
      },
    ],
  } satisfies ProviderAccountsOverview;
  const providerUpdateResult = {
    method: {
      ...providerOverview.methods[0]!,
      cliVersion: "0.120.0",
      update: {
        latestVersion: "0.120.0",
        updateAvailable: false,
        canUpdate: false,
        state: "succeeded",
        startedAt: now,
        finishedAt: now,
      },
    },
    message: "Updated Codex to v0.120.0.",
  } satisfies ProviderUpdateResult;
  const providerAccounts = new Proxy(
    {
      listOverview: async () => providerOverview,
      updateProvider: async () => providerUpdateResult,
      resolveUsageTarget: () => undefined,
      close: async () => {},
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target];
        throw new Error(`Unexpected providerAccounts call in contract test: ${String(prop)}`);
      },
    },
  ) as unknown as ProviderAccountsService;

  const google = fakeGoogle();
  const { app, directRoutes } = await createApp(config, runtime, {
    store,
    google: createGoogleConnections(store, { fetchImpl: google.fetchImpl }),
    background: false,
    sendApns: async () => {},
    providerAccounts,
    directAddresses: () => [
      { kind: "tailnet", address: SECOND_LOOPBACK },
      { kind: "lan", address: "127.0.0.1" },
    ],
  });
  await directRoutes!.start(3_600_000);
  const fixtures = new Map<string, { request: string; response: unknown }>();
  const pendingSecureAborts: AbortController[] = [];

  try {
    const signIn = async (member: "one" | "two") => {
      const state = randomBytes(32).toString("base64url");
      const codeVerifier = randomBytes(32).toString("base64url");
      const query = new URLSearchParams({
        state,
        code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
        code_challenge_method: "S256",
      });
      const started = await app.inject(`/native/sign-in?${query}`);
      const completed = await app.inject({
        method: "POST",
        url: "/api/auth/native/complete",
        headers: { origin, cookie: `native_flow=${started.cookies[0]!.value}` },
        payload: { member },
      });
      const code = new URL(completed.json().callback).searchParams.get("code");
      return app.inject({
        method: "POST",
        url: "/api/auth/native/exchange",
        payload: { code, state, codeVerifier },
      });
    };
    const exchange = await signIn("one");
    await signIn("two");
    const authorization = `Bearer ${exchange.json().token}`;

    const record = async (
      name: string,
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: string,
      payload?: unknown,
      headers: Record<string, string> = {},
    ) => {
      expect(fixtures.has(name), `duplicate fixture ${name}`).toBe(false);
      const response = await app.inject({
        method,
        url,
        ...(payload !== undefined ? { payload: payload as string | object } : {}),
        headers: { authorization, ...headers },
      });
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(200);
      fixtures.set(name, { request: `${method} ${url}`, response: response.json() });
      return response.json();
    };

    const auth = await app.inject("/api/auth/config");
    fixtures.set("auth-config", { request: "GET /api/auth/config", response: auth.json() });
    fixtures.set("auth-native-exchange", {
      request: "POST /api/auth/native/exchange",
      response: exchange.json(),
    });
    store.accounts.user({
      id: "local-one",
      email: "one@localhost.invalid",
      name: "Local member one",
      picture: "https://lh3.googleusercontent.com/a/contract-fixture",
    });

    // Provision native harness credentials and bots through the real harness runtime.
    store.managedBots.upsertCredential({
      id: "cred-claude",
      label: "Household Claude",
      kind: "subscription",
      source: "cli_login",
      vendor: "anthropic",
      ownerId: "local-one",
      osUser: currentOsUser,
      allowedHarnesses: ["claude-code"],
      accountLabel: "one@localhost.invalid",
    });
    store.managedBots.upsertCredential({
      id: "cred-codex",
      label: "Household Codex",
      kind: "subscription",
      source: "cli_login",
      vendor: "openai",
      ownerId: "local-one",
      osUser: currentOsUser,
      allowedHarnesses: ["codex"],
      accountLabel: "one@localhost.invalid",
    });

    await harnessRuntime.saveBot({
      name: "Household",
      description: "Plans meals and errands",
      instructions: "Be concise.",
      harness: "claude-code",
      model: "claude-sonnet",
      provider: "anthropic",
      credentialId: "cred-claude",
      enabledMcpServers: ["calendar"],
      enabledTools: ["terminal", "web"],
      shared: true,
    });
    await harnessRuntime.saveBot({
      name: "Garden",
      description: "Tracks planting and watering.",
      instructions: "Be practical.",
      harness: "codex",
      model: "gpt-mini",
      provider: "openai",
      ownerId: "local-one",
      credentialId: "cred-codex",
      shared: false,
    });
    await harnessRuntime.saveBot({
      name: "Archive",
      description: "Stores seasonal household notes.",
      instructions: "Keep brief notes.",
      harness: "claude-code",
      model: "claude-haiku",
      provider: "anthropic",
      credentialId: "cred-claude",
      shared: true,
    });
    store.presentations.savePresentation("garden", {
      shared: false,
      ownerId: "local-one",
      avatar: gardenAvatar,
    });
    store.presentations.savePresentation("archive", {
      shared: true,
      avatar: archiveAvatar,
    });

    // Seed an active skill so `bot-skills`, `bot-detail`, and `learning` see real native skills.
    const initialSkill = store.memory.proposeSkillEdit(
      "household",
      {
        op: "create",
        slug: "meal-planning",
        title: "Meal planning",
        description: "Plan balanced meals.",
        body: "# Meal planning\nPlan five vegetarian dinners.",
      },
      { reason: "Seed meal planning skill", origin: "bot" },
    );
    if (initialSkill.status !== "pending") throw new Error("Expected pending initial skill");
    store.memory.approve("household", initialSkill.revision.id, "user:local-one");

    // Seed a completed historical turn in SQLite transcripts so conversation/history/files/deliverables
    // exercise every message role, card, attachment, progress line, and steered user message.
    store.transcripts.appendMessages("household", seededMessages, "harness");
    store.transcripts.markCanonicalLocal("household");

    await record("preferences", "PATCH", "/api/preferences", preferences);
    await record("preferences-models", "PUT", "/api/preferences/models", {
      modelFavorites: preferences.modelFavorites,
    });
    await record("bot-avatar", "PUT", "/api/bots/household/avatar", householdAvatar);
    await record("bot-voice", "PUT", "/api/bots/household/voice", { voice: "sage" });
    await record("bot-update", "PATCH", "/api/bots/household", {
      confirmModel: true,
      name: "Household",
      description: "Plans meals and errands",
      instructions: "Be concise.",
      model: "claude-sonnet",
      provider: "anthropic",
      enabledMcpServers: ["calendar"],
      shared: true,
    });
    await record("bot-detail", "GET", "/api/bots/household");
    const upload = multipart("file", "pantry.txt", "text/plain", "Rice, beans, basil");
    const uploadedFile = (await record(
      "bot-upload",
      "POST",
      "/api/bots/household/uploads",
      upload.payload,
      upload.headers,
    )) as FileRef;
    const chunks = ["a".repeat(1024 * 1024), "end"];
    const checksums = chunks
      .map((body) => createHash("sha256").update(body).digest("hex"))
      .join(",");
    for (const [index, bytes] of chunks.entries()) {
      const part = multipart("file", "large.txt", "text/plain", bytes);
      await record(
        index ? "bot-upload-complete" : "bot-upload-chunk",
        "PUT",
        "/api/bots/household/uploads",
        part.payload,
        {
          ...part.headers,
          "upload-id": "ce01db9b-0e44-4dcd-9af4-57e8abad0c93",
          "upload-offset": String(index * 1024 * 1024),
          "upload-length": String(1024 * 1024 + 3),
          "upload-checksums": checksums,
        },
      );
    }
    await record("connection-retry", "POST", "/api/connection/retry", {});
    await record("models", "GET", "/api/models?botId=household");
    await record("bot-inference", "GET", "/api/bots/household/inference");
    await record("bot-inference-save", "PATCH", "/api/bots/household/inference", {
      reasoning: "high",
    });
    await record("bot-skills", "GET", "/api/bots/household/skills");

    // Start real active turns on `household` (working) and `garden` (waiting) via FakeDriver.
    const submitted = (await record("message-submit", "POST", "/api/bots/household/messages", {
      requestId: ids.submission,
      text: "Plan five dinners",
      attachments: [uploadedFile],
    })) as { runId: string };
    const householdSession = await claudeRaw.waitForTurn(submitted.runId);
    householdSession.emit({
      type: "tool.started",
      turnId: submitted.runId,
      callId: "call-search",
      name: "web_search",
      arguments: '{"query":"easy dinners"}',
    });
    householdSession.emit({
      type: "tool.completed",
      turnId: submitted.runId,
      callId: "call-search",
      name: "web_search",
      output: '{"ok":true,"url":"https://recipes.example.test"}',
    });
    householdSession.emit({
      type: "tool.started",
      turnId: submitted.runId,
      callId: "call-calendar",
      name: "calendar_read",
      arguments: "{}",
    });
    householdSession.emit({
      type: "tool.completed",
      turnId: submitted.runId,
      callId: "call-calendar",
      name: "calendar_read",
      error: "Calendar access expired.",
    });
    await record("submission", "GET", `/api/submissions/${ids.submission}`);

    const gardenSubmitted = await harnessRuntime.submit({
      botId: "garden",
      requestId: ids.gardenSubmission,
      text: "Check the garden beds",
      attachments: [],
      senderId: "local-one",
    });
    const gardenSession = await codexRaw.waitForTurn(gardenSubmitted.runId);
    gardenSession.emit({
      type: "question.asked",
      turnId: gardenSubmitted.runId!,
      requestId: "clarify-beds",
      title: "Which beds?",
      prompt: "Which raised beds should I check?",
      questions: [{ id: "beds", question: "Choose beds", options: ["North", "South"] }],
    });

    await record("bootstrap", "GET", "/api/bootstrap?roster=lean&activity=1");
    await record("message-steer", "POST", "/api/bots/garden/steer", {
      requestId: ids.steer,
      text: "Also check the herbs",
    });

    // Live Activity shows Garden waiting (needs user) and Household working.
    store.personalState.savePreferences("local-one", { ...preferences, followBots: ["garden"] });
    await record("live-activity-register", "PUT", "/api/native/live-activity", {
      deviceId: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
      token: "ab".repeat(32),
      botIds: ["household"],
    });
    await record("live-activity", "GET", "/api/native/live-activity");
    store.personalState.savePreferences("local-one", preferences);

    // Drafts, read position, presence, and device activity.
    await record("bot-draft-save", "PUT", "/api/bots/household/draft", {
      text: "Add basil",
      attachments: [attached],
      baseRevision: 1,
    });
    await record("bot-draft", "GET", "/api/bots/household/draft");
    const conflict = await app.inject({
      method: "PUT",
      url: "/api/bots/household/draft",
      payload: { text: "Edited on an old copy", attachments: [], baseRevision: 0 },
      headers: { authorization },
    });
    expect(conflict.statusCode).toBe(409);
    fixtures.set("bot-draft-conflict", {
      request: "PUT /api/bots/household/draft",
      response: conflict.json(),
    });
    await record("bot-read-position", "PUT", "/api/bots/household/read-position", {
      messageId: "message-assistant",
      scrollTop: 240.5,
    });
    await record("bot-presence", "PUT", "/api/bots/household/presence", {
      client: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
      state: "active",
    });
    await record("device-activity", "PUT", "/api/devices/activity", {
      deviceId: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
      state: "active",
      idleMs: 0,
    });

    // Queue management while `household` is actively running a turn.
    const queuedFirst = store.queue.enqueue({
      botId: "household",
      requestId: ids.queueItem,
      senderId: "local-one",
      senderName: "Local member one",
      text: "Also pick up olive oil",
      files: [attached],
      priority: "normal",
    });
    await record("queue", "GET", "/api/bots/household/queue");
    const queuedSecond = store.queue.enqueue({
      botId: "household",
      requestId: ids.queueItemSecond,
      senderId: "local-one",
      senderName: "Local member one",
      text: "Grab sparkling water",
      files: [],
      priority: "normal",
    });
    await record("queue-edit", "PATCH", `/api/bots/household/queue/${queuedFirst.id}`, {
      text: "Also pick up extra-virgin olive oil",
      expectedRevision: queuedFirst.editRevision,
    });
    await record("queue-reorder", "POST", `/api/bots/household/queue/${queuedSecond.id}/reorder`, {
      beforeItemId: queuedFirst.id,
    });
    await record(
      "queue-send-now",
      "POST",
      `/api/bots/household/queue/${queuedSecond.id}/send-now`,
      {},
    );
    await record("queue-cancel", "DELETE", `/api/bots/household/queue/${queuedSecond.id}`);
    store.queue.cancel("household", queuedFirst.id);

    // Attach real clarify question + real nativeVault pending secure requests to `household`,
    // capture `conversation`, and answer the pending code request through the real HTTP route.
    householdSession.emit({
      type: "question.asked",
      turnId: submitted.runId,
      requestId: "clarify-store",
      title: "Which store?",
      prompt: "Choose where to shop this week.",
      questions: [
        { id: "store", question: "Which store should I use?", options: ["Market", "Co-op"] },
        {
          id: "extras",
          question: "Anything else?",
          options: ["Basil (Recommended)", "Bread"],
          multiple: true,
        },
      ],
    });
    const loginAbort = new AbortController();
    const codeAbort = new AbortController();
    const secretAbort = new AbortController();
    pendingSecureAborts.push(loginAbort, codeAbort, secretAbort);
    const pendingLogin = harnessRuntime.requestLogin(
      {
        botId: "household",
        origin: "https://grocer.example.test",
        label: "Grocer",
        purpose: "Save the grocery login",
      },
      loginAbort.signal,
    );
    const pendingCode = harnessRuntime.requestCode(
      {
        botId: "household",
        origin: "https://grocer.example",
        description: "Grocer",
        hint: "Sent to the family phone",
      },
      codeAbort.signal,
    );
    const pendingSecret = harnessRuntime.requestSecret(
      {
        botId: "household",
        name: "GROCER_API_KEY",
        prompt: "Grocer API key",
      },
      secretAbort.signal,
    );

    const conversationData = (await record(
      "conversation",
      "GET",
      "/api/bots/household/conversation",
    )) as {
      attention?: {
        id: string;
        kind: string;
        secure?: { epoch: string; sessionId: string; method: string };
      }[];
    };
    const codeAttention = conversationData.attention?.find(
      (item) => item.kind === "secure" && item.secure?.method === "vault.code",
    );
    // A secret asked for in the same turn belongs to that member too.
    expect(
      conversationData.attention?.find((item) => item.secure?.method === "secret"),
    ).toMatchObject({
      secure: { requestedBy: { id: "local-one", name: "Local member one" } },
    });
    // The card names the real host and belongs to the member whose turn asked.
    expect(codeAttention).toMatchObject({
      title: "Verification code for grocer.example",
      secure: {
        site: "grocer.example",
        origin: "https://grocer.example",
        description: "Grocer",
        requestedBy: { id: "local-one", name: "Local member one" },
      },
    });
    await record(
      "vault-secure-answer",
      "POST",
      `/api/bots/household/secure-requests/${codeAttention!.id}`,
      {
        epoch: codeAttention!.secure!.epoch,
        sessionId: codeAttention!.secure!.sessionId,
        method: "vault.code",
        value: "123456",
      },
    );
    expect(await pendingCode).toEqual({ status: "submitted", code: "123456" });
    loginAbort.abort();
    secretAbort.abort();
    await Promise.all([pendingLogin, pendingSecret]);

    // Answer the pending clarify questions so both active turns can settle cleanly.
    await harnessRuntime.answerRequest("household", `${submitted.runId}:clarify-store`, {
      store: "Market",
      extras: '["Basil (Recommended)"]',
    });
    await harnessRuntime.answerRequest("garden", `${gardenSubmitted.runId!}:clarify-beds`, {
      beds: "North",
    });

    // Finish both active turns with real metered token usage on `household`.
    householdSession.emit({
      type: "usage.reported",
      turnId: submitted.runId,
      inputTokens: 48000,
      cachedInputTokens: 120000,
      outputTokens: 9100,
      cost: { usd: 0.42 },
    });
    householdSession.emit({
      type: "turn.completed",
      turnId: submitted.runId,
      text: "Updated the five dinners for this week.",
    });
    gardenSession.emit({
      type: "turn.completed",
      turnId: gardenSubmitted.runId!,
      text: "Checked the raised beds.",
    });
    await waitUntil(async () => {
      const bots = await harnessRuntime.listBots();
      return bots.every((bot) => bot.activity === "idle");
    }, "bots to return to idle");

    await record("bot-files", "GET", "/api/bots/household/files?before=message-assistant");
    // Previews of settled tool calls, and one call read whole on demand.
    const compact = (await record(
      "conversation-compact",
      "GET",
      "/api/bots/household/conversation?compactTools=1&livePreviews=1",
    )) as { messages: Message[] };
    const preview = compact.messages.find((message) => message.id === "message-tool")?.toolCall;
    expect(preview?.compacted).toBe(true);
    expect(preview!.result!.length).toBeLessThan(searchResult.length);
    const whole = (await record(
      "tool-call",
      "GET",
      "/api/bots/household/tool-calls/call-search?messageId=message-tool",
    )) as ToolCall;
    expect(whole.result).toBe(searchResult);
    expect(whole.compacted).toBeUndefined();
    const card = "/api/bots/household/messages/message-assistant/cards/groceries/state";
    await record("card-state-save", "PUT", card, {
      checkedIds: ["milk"],
      notes: {},
      base: { checkedIds: [], notes: {} },
    });
    await record("card-state", "GET", card);

    // Voice transcription, spoken playback, live Talk session, and live Talk ask.
    const audio = multipart("audio", "voice.m4a", "audio/mp4", "fixture audio");
    await record(
      "voice-transcript",
      "POST",
      "/api/bots/household/voice/transcribe",
      audio.payload,
      audio.headers,
    );
    await record("voice-speak", "POST", "/api/bots/household/voice/speak", {
      messageId: "message-assistant",
    });
    await record("talk-session", "POST", "/api/bots/household/talk/session", {});
    claudeRaw.onTurn = (_spec, session, input) => {
      queueMicrotask(() => {
        session.emit({
          type: "text.delta",
          turnId: input.turnId,
          delta: "We have basil and tomatoes ready.",
        });
        session.emit({
          type: "turn.completed",
          turnId: input.turnId,
          text: "We have basil and tomatoes ready.",
        });
      });
    };
    await record("talk-ask", "POST", "/api/bots/household/talk/ask", {
      requestId: ids.talkAsk,
      request: "What is in the pantry?",
    });
    claudeRaw.onTurn = undefined;

    // Native groups: real SQLite room + coordinator + live running turn + stop + context + update.
    store.nativeGroups.createRoom(
      {
        id: "room-dinner",
        name: "Dinner team",
        leadBotId: "garden",
        memberBotIds: ["household", "garden"],
        description: "Plan the week's dinners.",
        maxRounds: 3,
        createdBy: "local-one",
      },
      Date.parse(at("10:00")),
    );
    store.nativeGroups.setRoomContextExtras("room-dinner", {
      notes: "No mushrooms.\nBudget is $120.",
      routing: "lead",
    });
    await record("groups", "GET", "/api/groups");
    const createdGroup = (await record("group-create", "POST", "/api/groups", {
      requestId: ids.group,
      name: "Weekend crew",
      botIds: ["household", "garden"],
    })) as { room: { room_id: string } };
    await record("group-update", "PATCH", "/api/groups/room-dinner", {
      requestId: ids.groupUpdate,
      rosterReview: {
        currentBotIds: ["household", "garden"],
        proposedBotIds: ["household", "garden"],
        currentAudience: "private",
        proposedAudience: "private",
        shareConversation: false,
      },
      name: "Dinner team",
      botIds: ["household", "garden"],
      maxRounds: 3,
    });
    await record("group-message", "POST", "/api/groups/room-dinner/messages", {
      requestId: ids.groupMessage,
      threadId: "thread-1",
      text: "Plan dinners together",
    });
    await waitUntil(async () => {
      const state = await app.inject({
        method: "GET",
        url: "/api/groups/room-dinner",
        headers: { authorization },
      });
      return state.json().driver_status?.working === true;
    }, "group room turn to start");
    await record("group-state", "GET", "/api/groups/room-dinner");
    await record("group-log", "GET", "/api/groups/room-dinner/log?since=0");
    await record("group-log-state", "GET", "/api/groups/room-dinner/log?since=0&state=1");
    await record("group-stop", "POST", "/api/groups/room-dinner/stop", {
      requestId: ids.groupStop,
    });
    await record("group-context", "POST", "/api/groups/room-dinner/context", {
      requestId: ids.groupContext,
      expectedRoster: { botIds: ["household", "garden"], audience: "private" },
      purpose: "Plan the week's dinners.",
      notes: "No mushrooms.",
      leadMemberId: "garden",
    });
    await record("group-archive", "DELETE", `/api/groups/${createdGroup.room.room_id}`);

    // Native routines: real SQLite routines, schedule preview, live trial run on FakeDriver,
    // real run results, output, routine-runs page, and stop.
    claudeRaw.onTurn = (spec, session, input) => {
      if (!spec.sessionKey.startsWith("routine-")) return;
      queueMicrotask(() => {
        session.emit({
          type: "text.delta",
          turnId: input.turnId,
          delta: "Five dinners and a grocery list.",
        });
        session.emit({
          type: "turn.completed",
          turnId: input.turnId,
          text: "Five dinners and a grocery list.",
        });
      });
    };
    const createdMorning = (await record("routine-create", "POST", "/api/routines", {
      botId: "household",
      name: "Morning brief",
      prompt: "Prepare a morning brief.",
      schedule: "0 7 * * *",
      enabled: true,
      recipientIds: ["local-one", "local-two"],
      roomIds: ["room-dinner"],
      timezone: "America/Chicago",
      quietHours: { start: "22:00", end: "07:00" },
      missedPolicy: "skip",
    })) as Routine;
    const morningId = createdMorning.id;
    const gardenRoutineRes = await app.inject({
      method: "POST",
      url: "/api/routines",
      headers: { authorization },
      payload: {
        botId: "garden",
        name: "Watering reminder",
        prompt: "Remind me to water.",
        schedule: "0 18 * * *",
        enabled: false,
        recipientIds: ["local-one"],
        timezone: "America/Chicago",
      },
    });
    expect(gardenRoutineRes.statusCode, gardenRoutineRes.body).toBe(200);
    // A routine with a script, so clients decode who answers for it. The route's check is tested apart.
    const garden = gardenRoutineRes.json<Routine>();
    await harnessRuntime.saveRoutine({ ...garden, script: "water.sh" }, garden.id, {
      scriptAuthorId: "local-one",
    });
    await record("routine-save", "PUT", `/api/routines/${morningId}`, {
      revision: createdMorning.revision,
      botId: "household",
      name: "Morning brief",
      prompt: "Prepare a morning brief.",
      schedule: "0 7 * * *",
      enabled: true,
      recipientIds: ["local-one", "local-two"],
      roomIds: ["room-dinner"],
      timezone: "America/Chicago",
      quietHours: { start: "22:00", end: "07:00" },
      missedPolicy: "skip",
      allowUnattendedActions: true,
    });
    const staleRoutine = await app.inject({
      method: "PUT",
      url: `/api/routines/${morningId}`,
      headers: { authorization },
      payload: createdMorning,
    });
    expect(staleRoutine.statusCode).toBe(409);
    fixtures.set("routine-conflict", {
      request: `PUT /api/routines/${morningId}`,
      response: staleRoutine.json(),
    });
    await record("routines", "GET", "/api/routines");
    await record("routine-templates", "GET", "/api/routines/templates");
    await record("routine-preview", "POST", "/api/routines/preview", {
      botId: "household",
      schedule: "0 7 * * *",
      timezone: "Pacific/Honolulu",
    });
    await record("routine-preview-weekly", "POST", "/api/routines/preview", {
      botId: "household",
      schedule: "0 16 * * 0",
      timezone: "America/Chicago",
    });
    await record("routine-run", "POST", `/api/routines/${morningId}/run`, {
      requestId: ids.run,
    });
    await waitUntil(async () => {
      const check = await app.inject({
        method: "GET",
        url: `/api/routines/${morningId}/runs/${ids.run}`,
        headers: { authorization },
      });
      return check.json().status === "completed";
    }, "routine trial to complete");
    await record("routine-run-receipt", "GET", `/api/routines/${morningId}/runs/${ids.run}`);
    // A group chat that could not take the post, so clients decode how a run reports it.
    store.nativeRoutines.recordRoomFailure(
      store.nativeRoutines.listRuns(morningId)[0]!.id,
      "room-dinner",
      "Dinner plans",
    );
    const results = (await record(
      "routine-results",
      "GET",
      `/api/bots/household/routines/${morningId}/results`,
    )) as { id: string }[];
    expect(results.length).toBeGreaterThan(0);
    const resultId = results[0]!.id;
    await record(
      "routine-output",
      "GET",
      `/api/bots/household/routines/${morningId}/results/${resultId}`,
    );
    await record("routine-runs", "GET", "/api/bots/household/routine-runs");
    await record("routine-stop", "POST", `/api/routines/${morningId}/stop`, {});
    claudeRaw.onTurn = undefined;

    // Multi-bot Today, Search, and Automations with `archive` simulating an unavailable bot.
    const event = {
      id: "event-dinner",
      botId: "household",
      runId: "run-dinner",
      routineId: morningId,
      kind: "completed",
      title: "Dinner plan ready",
      body: "Five dinners and a grocery list.",
      occurredAt: at("11:05"),
      files: [generated],
    } satisfies RuntimeEvent;
    store.events.recordEvents([event], "cursor-1");
    simulateArchiveOffline = true;
    store.usage.setBackgroundLimit(5_000_000);
    await record("automations", "GET", "/api/automations");
    await record("automations-week", "GET", "/api/automations?days=7");
    const email = {
      id: "pickup",
      type: "email",
      title: "Arrange pickup",
      to: ["coop@example.test"],
      body: "Can we collect the plants on Friday?",
    };
    const gardenDrafts = [
      [email],
      [
        {
          ...email,
          id: "pickup2__revises__pickup",
          body: "Can we collect the plants on Saturday?",
        },
        { type: "event", id: "visit", title: "Collect plants", start: "2026-10-03T10:00:00-05:00" },
      ],
    ];
    store.transcripts.appendMessages(
      "garden",
      gardenDrafts.map((cards, i) => ({
        id: `garden-draft-${i}`,
        role: "assistant" as const,
        text: "Drafts ready.\n```agent-ui\n" + JSON.stringify({ version: 1, cards }) + "\n```",
        createdAt: at(i ? "11:59" : "11:58"),
      })),
      "harness",
    );
    const today = (await record("today", "GET", "/api/today")) as {
      generatedAt: string;
      frontier: string;
    };
    await record("today-reviewed", "PUT", "/api/today/reviewed", {
      botId: "garden",
      messageId: "garden-draft-1",
      cardId: "pickup2__revises__pickup",
    });
    await record("today-seen", "PUT", "/api/today/seen", {
      seenAt: today.generatedAt,
      frontier: today.frontier,
    });
    await record("search", "GET", "/api/search?q=dinners");
    simulateArchiveOffline = false;

    // Native profile memory (WildBots SQLite store).
    const emptyMemory = await app.inject({
      method: "GET",
      url: "/api/bots/household/memory",
      headers: { authorization },
    });
    expect(emptyMemory.statusCode).toBe(200);
    const seedMemory = await app.inject({
      method: "PATCH",
      url: "/api/bots/household/memory/memory",
      headers: { authorization },
      payload: {
        revision: emptyMemory.json().documents[0].revision,
        entries: [{ text: "The household prefers vegetarian dinners." }],
      },
    });
    expect(seedMemory.statusCode, seedMemory.body).toBe(200);
    const currentMemory = (await record("memory", "GET", "/api/bots/household/memory")) as {
      documents: { target: string; revision: string; entries: { id: string; text: string }[] }[];
    };
    const savedMemory = (await record("memory-save", "PATCH", "/api/bots/household/memory/memory", {
      revision: currentMemory.documents[0]!.revision,
      entries: [
        currentMemory.documents[0]!.entries[0]!,
        { text: "Prefer local seasonal produce." },
      ],
    })) as {
      documents: { target: string; revision: string; entries: { id: string; text: string }[] }[];
    };
    const secondEntry = savedMemory.documents[0]!.entries.find(
      (entry) => entry.text === "Prefer local seasonal produce.",
    );
    expect(secondEntry).toBeDefined();
    await record("memory-delete", "DELETE", "/api/bots/household/memory/memory", {
      revision: savedMemory.documents[0]!.revision,
      entryId: secondEntry!.id,
    });

    // Learning proposals: overview, settings, approve, reject, revisions, undo.
    const pendingSkill = store.memory.proposeSkillEdit(
      "household",
      {
        op: "update",
        slug: "meal-planning",
        body: "# Meal planning\nPlan five vegetarian dinners and check pantry staples.",
      },
      { reason: "Include pantry check before building the list", origin: "learning" },
    );
    if (pendingSkill.status !== "pending") throw new Error("Expected pending skill update");
    const proposalId = pendingSkill.revision.id;
    const learning = await record("learning", "GET", "/api/bots/household/learning");
    // Today and Settings use one full comparison and require the same pending revision.
    const reviewing = await app.inject({
      method: "GET",
      url: "/api/today",
      headers: { authorization },
    });
    expect(reviewing.statusCode).toBe(200);
    expect(reviewing.json().learningProposals).toContainEqual({
      botId: "household",
      botName: "Household",
      revision: learning.pending[0],
    });
    await record("learning-settings", "PUT", "/api/bots/household/learning/settings", {
      autoApply: false,
    });
    await record(
      "learning-approve",
      "POST",
      `/api/bots/household/learning/proposals/${proposalId}/approve`,
      {},
    );
    fixtures.get("learning-approve")!.request =
      "POST /api/bots/household/learning/proposals/normalized-revision/approve";
    const pendingReject = store.memory.proposeSkillEdit(
      "household",
      {
        op: "update",
        slug: "meal-planning",
        body: "# Meal planning\nOrder takeout every night.",
      },
      { reason: "Alternative dinner shortcut", origin: "learning" },
    );
    if (pendingReject.status !== "pending") throw new Error("Expected pending reject skill update");
    await record(
      "learning-reject",
      "POST",
      `/api/bots/household/learning/proposals/${pendingReject.revision.id}/reject`,
      {},
    );
    fixtures.get("learning-reject")!.request =
      "POST /api/bots/household/learning/proposals/normalized-revision/reject";
    await record("learning-revisions", "GET", "/api/bots/household/learning/revisions");
    await record(
      "learning-undo",
      "POST",
      `/api/bots/household/learning/revisions/${proposalId}/undo`,
      {},
    );
    fixtures.get("learning-undo")!.request =
      "POST /api/bots/household/learning/revisions/normalized-revision/undo";

    await record("history", "GET", "/api/bots/household/history/household?offset=0");
    await record("saved-session", "POST", "/api/saved", {
      botId: "household",
      kind: "session",
      sessionId: "household",
      messageId: "message-assistant",
      offset: 0,
      title: "Five dinners",
    });
    await record("saved-routine", "POST", "/api/saved", {
      botId: "household",
      kind: "routine",
      routineId: morningId,
      resultId,
      title: "Dinner ideas",
    });
    await record("saved-replies", "GET", "/api/bots/household/history/household/saved");
    await record("saved", "GET", "/api/saved");
    await record("usage-accounts", "GET", "/api/usage/accounts");
    await record("provider-accounts", "GET", "/api/provider-accounts");
    await record("provider-update", "POST", "/api/provider-accounts/providers/codex/update", {});

    // Native encrypted vault: add login, add secret, overview, update login, remove login & secret.
    const addedLogin = (await record(
      "vault-login-add",
      "POST",
      "/api/bots/household/vault/logins",
      {
        label: "Grocer",
        origin: "https://grocer.example.test",
        identifierType: "email",
        identifier: "one@example.test",
        password: "fixture-password",
        otpSecret: "JBSWY3DPEHPK3PXP",
      },
    )) as { id: string };
    await record("vault-secret-add", "POST", "/api/bots/household/vault/secrets", {
      name: "GROCER_API_KEY",
      value: "fixture-secret-value",
    });
    await record("vault", "GET", "/api/bots/household/vault");
    await record(
      "vault-login-update",
      "PATCH",
      `/api/bots/household/vault/logins/${addedLogin.id}`,
      { label: "Grocer Co-op" },
    );
    await record(
      "vault-login-remove",
      "DELETE",
      `/api/bots/household/vault/logins/${addedLogin.id}`,
    );
    await record(
      "vault-secret-remove",
      "DELETE",
      "/api/bots/household/vault/secrets/GROCER_API_KEY",
    );

    // Connect Google as the app does it: sign in, come back through the app link, finish.
    await record("google-client-save", "PUT", "/api/google/client", GOOGLE_CLIENT);
    const googleStart = (await record("google-connect", "POST", "/api/google/gmail/connect")) as {
      url: string;
    };
    google.state.refreshTokenExpiresIn = 7 * 86_400;
    const consented = google.consent(googleStart.url, { email: "one@gmail.example" });
    const returned = new URL(
      (await app.inject(`/google/callback?code=${consented.code}&state=${consented.state}`)).headers
        .location as string,
    );
    await record("google-finish", "POST", "/api/google/finish", {
      flowId: returned.searchParams.get("flow"),
      key: returned.searchParams.get("key"),
    });
    await record("google", "GET", "/api/google");
    await record("google-disconnect", "POST", "/api/google/gmail/disconnect");
    await record("google-client-remove", "DELETE", "/api/google/client");
    // The sign-in address carries values that are new every time.
    const address = new URL(googleStart.url);
    address.searchParams.set("state", "normalized-state");
    address.searchParams.set("code_challenge", "normalized-challenge");
    fixtures.get("google-connect")!.response = { url: address.toString() };

    // External integrations (OAuth / third-party MCP provider contract).
    await record("integrations", "GET", "/api/integrations?profile=household");
    await record("integration-connect", "POST", "/api/integrations/google-calendar/connect", {
      profile: "household",
      fields: { calendar: "primary" },
    });
    await record("integration-check", "POST", "/api/integrations/google-calendar/check", {
      profile: "household",
    });
    await record("integration-disconnect", "POST", "/api/integrations/google-calendar/disconnect", {
      profile: "household",
    });
    await record(
      "integration-flow",
      "GET",
      `/api/integrations/flows/${integrationFlow.flowId}?profile=household`,
    );
    await record(
      "integration-callback",
      "POST",
      `/api/integrations/flows/${integrationFlow.flowId}/callback`,
      {
        profile: "household",
        callbackUrl:
          "http://127.0.0.1:3000/integrations/google/callback?state=fixture&code=fixture",
      },
    );
    await record(
      "integration-flow-cancel",
      "DELETE",
      `/api/integrations/flows/${integrationFlow.flowId}?profile=household`,
    );
    await record("integration-mcp", "POST", "/api/integrations/mcp", {
      profile: "household",
      name: "recipes",
      url: "https://mcp.example.test/recipes",
      auth: "bearer",
      token: "fixture-token",
    });

    // Native push config, push test, direct routes, and computer control.
    await record("push-config", "GET", "/api/native/push/config");
    const regPush = await app.inject({
      method: "PUT",
      url: "/api/native/push/device",
      headers: { authorization },
      payload: {
        deviceId: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
        token: "cd".repeat(32),
      },
    });
    expect(regPush.statusCode, regPush.body).toBe(200);
    await record("push-test", "POST", "/api/native/push/test", { botId: "household" });

    // Listeners take any free port and make a new key each run, so both are normalized.
    await record("native-routes", "GET", "/api/native/routes");
    for (const route of (
      fixtures.get("native-routes")!.response as {
        routes: { url: string; certificateSha256: string }[];
      }
    ).routes) {
      route.url = route.url.replace(/:\d+$/, route.url.includes("127.0.0.1") ? ":3443" : ":3444");
      route.certificateSha256 = "q1Ue7mHzv1bS0n9yKXGJmWjv2sQxRZbL0dYc3Hc8V2E";
    }

    await record("computer", "GET", "/api/computer");
    // The terminal names this host's account and machine, which differ wherever the test runs.
    const computerResponse = fixtures.get("computer")!.response as { terminal: { target: string } };
    if (computerResponse.terminal.target) computerResponse.terminal.target = "normalized-target";
    await record("computer-desktop", "POST", "/api/computer/desktop", {
      viewerId: "viewer_contractFixture01",
    });
    await record("computer-control", "POST", "/api/computer/control", {
      action: "take",
      viewerId: "viewer_contractFixture01",
    });
    const computerControl = fixtures.get("computer-control")!.response as {
      terminal: { target: string };
    };
    if (computerControl.terminal.target) computerControl.terminal.target = "normalized-target";
    await record("computer-handoff", "POST", "/api/bots/household/computer-handoffs/handoff-1", {
      decision: "decline",
      epoch: "epoch-1",
      sessionId: "household",
    });

    // Mac Link, tasks, confirmations, main assistant preferences, channels, bot create.
    const enrolledMac = store.macs.enroll("local-one", {
      name: "Household MacBook",
      model: "Mac16,7",
      osVersion: "27.0.1",
      appVersion: "0.9",
    });
    expect(enrolledMac).toBeDefined();
    store.macs.seen(enrolledMac!.device.id);
    await record("mac-devices", "GET", "/api/mac/devices");
    for (const device of (
      fixtures.get("mac-devices")!.response as {
        devices: { id: string; availableVersion?: string }[];
      }
    ).devices) {
      device.id = "mac_contractFixtureDevice";
      // The current version moves with every Mac release; the fixture pins the field, not it.
      expect(device.availableVersion).toBeDefined();
      device.availableVersion = "1.0";
    }

    const seededTask = store.tasks.create({
      botId: "household",
      title: "Compare grocery prices",
      notes: "Check Market and Co-op weekly ads.",
      status: "ready_for_review",
      createdBy: "bot:household",
    });
    const reviewedTask = store.tasks.update(
      seededTask.id,
      { revision: seededTask.revision, summary: "Co-op is $14 cheaper this week." },
      { id: "bot:household", allowComplete: false },
    );
    const scheduled = await record("task-follow-up", "PATCH", `/api/tasks/${seededTask.id}`, {
      revision: reviewedTask.revision,
      followUpAt: "2026-10-02T14:30:00.000Z",
    });
    await record("tasks", "GET", "/api/tasks");
    const completedTask = await record("task-update", "PATCH", `/api/tasks/${seededTask.id}`, {
      revision: scheduled.task.revision,
      status: "done",
    });
    await record("task-resume", "PATCH", `/api/tasks/${seededTask.id}`, {
      revision: completedTask.task.revision,
      resume: true,
    });
    await record("task-create", "POST", "/api/tasks", {
      requestId: "00000000-0000-4000-8000-000000000099",
      botId: "household",
      title: "Inventory pantry",
    });

    const costco = (await record("list-create", "POST", "/api/lists", { name: "Costco" })) as {
      list: { id: string };
    };
    const listPath = `/api/lists/${costco.list.id}`;
    const added = (await record("list-add", "POST", `${listPath}/items`, {
      items: [
        { id: "0198d5a4-0000-4000-8000-000000000001", text: "Paper towels" },
        { id: "0198d5a4-0000-4000-8000-000000000002", text: "Coffee" },
        { id: "0198d5a4-0000-4000-8000-000000000003", text: "Batteries" },
      ],
    })) as { list: { items: { id: string }[] } };
    const [towels, coffee] = added.list.items;
    store.lists.setChecked(costco.list.id, coffee!.id, true, {
      userId: "local-two",
      botId: "household",
    });
    await record("list-check", "PATCH", `${listPath}/items/${towels!.id}`, { checked: true });
    await record("lists", "GET", "/api/lists");
    await record("list-remove", "DELETE", `${listPath}/items/${towels!.id}`);
    await record("list-items-restore", "POST", `${listPath}/items/restore`, { ids: [towels!.id] });
    await record("list-clear", "POST", `${listPath}/clear`);
    await record("list-delete", "DELETE", listPath);
    await record("list-restore", "POST", `${listPath}/restore`);

    const reminded = (await record("reminder-create", "POST", "/api/reminders", {
      text: "Move the sprinkler",
      at: "2026-10-02T17:00:00-05:00",
      recipientId: "local-one",
    })) as { reminder: { id: string } };
    const reminderPath = `/api/reminders/${reminded.reminder.id}`;
    store.reminders.create({
      recipientId: "local-two",
      creatorId: "local-one",
      text: "Bring in the mail",
      at: "2026-10-03T09:00:00-05:00",
    });
    await record("reminders", "GET", "/api/reminders");
    await record("reminder-snooze", "POST", `${reminderPath}/snooze`, {
      at: "2026-10-02T18:00:00-05:00",
    });
    await record("reminder-cancel", "POST", `${reminderPath}/cancel`);
    await record("reminder-restore", "POST", `${reminderPath}/restore`);
    await record("reminder-done", "POST", `${reminderPath}/done`);

    const seededConfirmation = store.confirmations.createPending({
      botId: "household",
      kind: "send_email",
      title: "Send grocery order email",
      summary: "Send the weekly grocery list to Co-op pickup.",
      target: "orders@coop.example.test",
      fields: [
        { label: "To", value: "orders@coop.example.test" },
        { label: "Subject", value: "Weekly pickup order" },
      ],
    });
    await record(
      "confirmations",
      "GET",
      `/api/confirmations?confirmationId=${seededConfirmation.id}`,
    );
    await record(
      "confirmation-decide",
      "POST",
      `/api/bots/household/confirmations/${seededConfirmation.id}`,
      { decision: "approved", note: "Go ahead" },
    );

    // Two more sign-ins of the same person, with different last uses so their order is fixed.
    store.accounts.session(
      hash("contract-web"),
      "local-one",
      "contract-csrf",
      Date.parse(now) + SESSION_MAX_AGE_MS,
    );
    store.accounts.sessionUsed(hash("contract-web"), "Chrome on Windows", Date.parse(at("09:15")));
    store.accounts.nativeSession(
      hash("contract-tablet"),
      "local-one",
      Date.parse(now) + SESSION_MAX_AGE_MS,
    );
    store.accounts.sessionUsed(
      hash("contract-tablet"),
      "WildBots on iPad",
      Date.parse(at("08:00")),
    );
    await record("sessions", "GET", "/api/sessions", undefined, {
      "x-wildbots-device": "iPhone",
    });
    // Session IDs come from random tokens; number them so the fixture stays the same.
    const listed = fixtures.get("sessions")!.response as { sessions: SignedInDevice[] };
    for (const [index, session] of listed.sessions.entries())
      session.id = String(index + 1).padStart(32, "0");
    await record("sessions-sign-out-others", "POST", "/api/sessions/sign-out-others");

    await record("preferences-main", "PUT", "/api/preferences/main", { botId: "garden" });
    await record("preferences-check-ins", "PUT", "/api/preferences/check-ins", {
      enabled: true,
      everyHours: 2,
      timezone: "America/Chicago",
    });
    await record("preferences-morning-brief", "PUT", "/api/preferences/morning-brief", {
      enabled: true,
      timeOfDay: "07:30",
      timezone: "America/Chicago",
    });

    const channel = await record("channel-create", "POST", "/api/channels", {
      requestId: "00000000-0000-4000-8000-000000000098",
      topic: "Trips",
      description: "Plan visits to public gardens.",
    });
    await record("channels", "GET", "/api/channels");
    const home = await app.inject({
      url: "/api/bootstrap?roster=lean",
      headers: { authorization },
    });
    expect(home.json().channels).toEqual([channel.channel]);
    const itinerary = {
      id: "trip",
      type: "itinerary",
      title: "Saturday in Austin",
      items: [{ id: "stop", title: "Botanical garden", time: "10 AM" }],
    };
    const view = { version: 1, title: "Trip budget", html: "<p>$45</p>" };
    store.transcripts.appendMessages(
      "garden",
      [
        {
          id: "garden-reply",
          role: "assistant",
          createdAt: at("11:55"),
          text: [
            "```wildbots-html",
            JSON.stringify(view),
            "```",
            "```agent-ui",
            JSON.stringify({ version: 1, cards: [itinerary] }),
            "```",
          ].join("\n"),
        },
      ],
      "harness",
    );
    await record("deliverables", "GET", "/api/deliverables?kind=all");
    await record(
      "deliverables-filtered",
      "GET",
      "/api/deliverables?kind=card&botId=garden&q=Itinerary",
    );
    const captureId = "8fe3242b-544a-4194-b92c-48faec3e1804";
    const capture = await app.inject({
      method: "POST",
      url: "/api/bots/garden/messages",
      headers: { authorization },
      payload: {
        requestId: captureId,
        text: buildBrainDumpPrompt("  Plan a trip.\nCall the vet. "),
        attachments: [],
      },
    });
    expect(capture.statusCode, capture.body).toBe(200);
    await record("brain-dump", "GET", `/api/submissions/${captureId}`);

    await record("bot-create", "POST", "/api/bots", {
      name: "Pantry",
      description: "Tracks pantry staples.",
      instructions: "Keep an updated list of staples.",
      harness: "claude-code",
      model: "claude-sonnet",
      provider: "anthropic",
      shared: false,
    });
    await record("bot-avatar-wisp", "PUT", "/api/bots/pantry/avatar", {
      mode: "wisp",
      variant: "loop",
      color: "#D97757",
      inkColor: "#282C27",
      strokeStyle: "tapered",
      coreStyle: "solid",
      seed: 42,
      eyes: "spark",
      vibe: "calm",
    });

    // A queue held behind an interrupted reply. Recorded last: it leaves `pantry` interrupted.
    for (const text of ["Restock flour", "Restock rice"])
      store.queue.enqueue({
        botId: "pantry",
        requestId: `contract-paused-${text}`,
        senderId: "local-one",
        senderName: "Local member one",
        text,
      });
    store.queue.fail("pantry", store.queue.claimNext("pantry", "run-cut-off")!.id, "Stopped.");
    await record("queue-paused", "GET", "/api/bots/pantry/queue");
    // The same cut-off reply, once it is known to have failed: it carries an ID to quote.
    store.events.recordEvents(
      [
        {
          id: "contract-failed",
          botId: "pantry",
          runId: "run-cut-off",
          kind: "failed",
          title: "Reply failed",
          occurredAt: "2026-10-01T12:00:00.000Z",
        },
      ],
      "0",
    );
    await record("conversation-failed", "GET", "/api/bots/pantry/conversation");
  } finally {
    for (const controller of pendingSecureAborts) controller.abort();
    await app.close();
    rmSync(tlsDirectory, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }

  const filesOut = new Map(
    [...fixtures].map(([name, fixture]) => [
      `${name}.json`,
      JSON.stringify(normalize(fixture), null, 2) + "\n",
    ]),
  );
  const committed = existsSync(directory)
    ? readdirSync(directory).filter((file) => file.endsWith(".json"))
    : [];
  if (process.env.UPDATE_CONTRACT === "1") {
    mkdirSync(directory, { recursive: true });
    for (const file of committed.filter((file) => !filesOut.has(file)))
      rmSync(join(directory, file));
    const written: string[] = [];
    for (const [file, text] of filesOut) {
      const dest = join(directory, file);
      if (existsSync(dest)) {
        try {
          if (isDeepStrictEqual(JSON.parse(readFileSync(dest, "utf8")), JSON.parse(text))) {
            continue;
          }
        } catch {
          // Overwrite malformed existing fixture.
        }
      }
      writeFileSync(dest, text);
      written.push(dest);
    }
    if (written.length > 0) {
      const oxfmt = fileURLToPath(new URL("../node_modules/.bin/oxfmt", import.meta.url));
      execFileSync(oxfmt, ["--write", ...written], { stdio: "pipe" });
    }
    return;
  }
  const problems = [
    ...committed
      .filter((file) => !filesOut.has(file))
      .map((file) => `${file} is no longer generated`),
    ...[...filesOut.keys()]
      .filter((file) => !committed.includes(file))
      .map((file) => `${file} is missing`),
  ];
  for (const [file, text] of filesOut) {
    if (!committed.includes(file)) continue;
    const expected = JSON.parse(readFileSync(join(directory, file), "utf8"));
    if (isDeepStrictEqual(expected, JSON.parse(text))) continue;
    problems.push(`${file} changed`);
    expect.soft(JSON.parse(text), `${file} changed. ${instruction}`).toEqual(expected);
  }
  expect(problems, `The iOS contract fixtures are out of date. ${instruction}`).toEqual([]);
});

function matchesApiRoute(requestLine: string, route: ApiRoute): boolean {
  const { method, path: routePath } = routeParts(route);
  const space = requestLine.indexOf(" ");
  if (space < 0) return false;
  const reqMethod = requestLine.slice(0, space);
  const rawPath = requestLine.slice(space + 1).split("?", 1)[0] ?? "";
  if (reqMethod !== method || !rawPath.startsWith("/api/")) return false;
  const reqSegments = rawPath.slice("/api".length).split("/");
  const routeSegments = routePath.split("/");
  if (reqSegments.length !== routeSegments.length) return false;
  return routeSegments.every(
    (segment, index) => segment.startsWith(":") || segment === reqSegments[index],
  );
}

it("maps every ApiRoute in the coverage manifest to a matching committed fixture or explicit exemption", () => {
  const committed = new Set(
    readdirSync(directory)
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length)),
  );
  for (const [route, entry] of Object.entries(apiRouteManifest) as [
    ApiRoute,
    ApiRouteContractEntry,
  ][]) {
    if (!("fixture" in entry)) continue;
    expect(
      committed.has(entry.fixture),
      `Manifest route "${route}" references missing fixture "${entry.fixture}.json"`,
    ).toBe(true);
    const fixtureData = JSON.parse(
      readFileSync(join(directory, `${entry.fixture}.json`), "utf8"),
    ) as { request: string };
    expect(
      matchesApiRoute(fixtureData.request, route),
      `Manifest route "${route}" mapped to "${entry.fixture}.json", whose request is "${fixtureData.request}"`,
    ).toBe(true);
  }
});

function parseSwiftContractCheckNames(swiftSource: string): string[] {
  const names: string[] = [];
  for (const match of swiftSource.matchAll(/^\s*"([a-z0-9-]+)"\s*:\s*check\(/gm)) {
    const name = match[1];
    if (name) names.push(name);
  }
  return names;
}

function diffSwiftContractCoverage(fixtureNames: readonly string[], swiftSource: string) {
  const expected = new Set(fixtureNames);
  const checked = new Set(parseSwiftContractCheckNames(swiftSource));
  return {
    missing: [...expected].filter((name) => !checked.has(name)).sort(),
    stale: [...checked].filter((name) => !expected.has(name)).sort(),
  };
}

it("covers every committed iOS contract fixture in ContractFixtureTests.swift", () => {
  const swiftPath = fileURLToPath(
    new URL("../ios/AgentInterfaceTests/ContractFixtureTests.swift", import.meta.url),
  );
  const swiftSource = readFileSync(swiftPath, "utf8");
  const fixtureNames = readdirSync(directory)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length));
  expect(fixtureNames.length).toBeGreaterThan(0);
  const { missing, stale } = diffSwiftContractCoverage(fixtureNames, swiftSource);
  expect(
    missing,
    "Add decoding checks to ios/AgentInterfaceTests/ContractFixtureTests.swift",
  ).toEqual([]);
  expect(
    stale,
    "Remove stale checks from ios/AgentInterfaceTests/ContractFixtureTests.swift",
  ).toEqual([]);
});

it("detects missing and stale Swift contract fixture checks", () => {
  const sample = `
    "bootstrap": check(Bootstrap.self) { _ in },
    "removed-fixture": check(Ok.self) { _ in },
  `;
  expect(diffSwiftContractCoverage(["bootstrap", "vault"], sample)).toEqual({
    missing: ["vault"],
    stale: ["removed-fixture"],
  });
});
