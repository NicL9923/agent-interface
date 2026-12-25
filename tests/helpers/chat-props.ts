import type { ComponentProps } from "react";
import { vi } from "vitest";
import type { Composer } from "../../src/app/Composer";
import type { Conversation } from "../../src/app/Conversation";
import type { Draft, SavedConversation } from "../../src/app/storage";
import { defaultPreferences, type Bootstrap, type Bot } from "../../src/shared/types";
import { allCapabilities } from "./bootstrap-fixture";

export type ComposerProps = ComponentProps<typeof Composer>;
export type ConversationProps = ComponentProps<typeof Conversation>;

const defaultBot = (): Bot => ({
  id: "bot-1",
  name: "Scout",
  shared: true,
  model: "m",
  activity: "idle",
});

const defaultBootstrap = (bot: Bot): Bootstrap => ({
  user: { id: "one", name: "One", email: "one@example.test" },
  household: [],
  preferences: { ...defaultPreferences },
  bots: [bot],
  capabilities: allCapabilities(),
  connection: { connected: true },
  csrfToken: "csrf",
});

export function composerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  const selected = overrides.selected ?? defaultBot();
  const botId = overrides.botId ?? selected.id;
  const boot = overrides.boot ?? defaultBootstrap(selected);
  const draft: Draft = { botId, userId: boot.user.id, text: "", attachments: [] };
  return {
    boot,
    selected,
    botId,
    prompts: [],
    state: "idle",
    active: false,
    connectionLost: false,
    connectionShown: false,
    draft,
    setDraft: vi.fn(),
    draftReady: true,
    uploads: [],
    previews: {},
    uploading: false,
    refusals: [],
    dismissRefusals: vi.fn(),
    upload: vi.fn(),
    retryUpload: vi.fn(),
    cancelUpload: vi.fn(),
    pending: null,
    receipt: null,
    sending: false,
    send: vi.fn(async () => {}),
    retry: vi.fn(),
    discard: vi.fn(),
    reviewed: false,
    setReviewed: vi.fn(),
    stopping: false,
    onStop: vi.fn(),
    ...overrides,
  };
}

export function conversationProps(overrides: Partial<ConversationProps> = {}): ConversationProps {
  const selected = overrides.selected ?? defaultBot();
  const botId = overrides.botId ?? selected.id;
  const boot = overrides.boot ?? defaultBootstrap(selected);
  const conversation: SavedConversation | null =
    "conversation" in overrides
      ? (overrides.conversation ?? null)
      : {
          botId,
          sessionId: "s-1",
          messages: [],
          files: [],
          activity: { state: "idle" },
          draft: null,
          readPosition: null,
        };
  return {
    boot,
    selected,
    botId,
    conversation,
    canonical: "canonical" in overrides ? (overrides.canonical ?? null) : conversation,
    ownRows: new Set<string>(),
    echo: null,
    state: "idle",
    showActivity: false,
    avatarState: "idle",
    connectionLost: false,
    connectionShown: false,
    offline: false,
    appUnavailable: false,
    checkingConnection: false,
    reconnect: vi.fn(async () => {}),
    error: "",
    setError: vi.fn(),
    notifications: {
      supported: false,
      permission: "default",
      subscribed: false,
      busy: false,
      error: "",
      notice: "",
      dismissed: true,
      enable: vi.fn(async () => {}),
      disable: vi.fn(async () => {}),
      dismiss: vi.fn(),
      test: vi.fn(async () => {}),
    } as unknown as ConversationProps["notifications"],
    scroll: { current: null },
    endSpace: { current: null },
    content: () => {},
    history: {
      complete: true,
      earlier: false,
      loading: false,
      failed: false,
      atLatest: true,
      atAttention: false,
      unseen: 0,
      loadEarlier: vi.fn(),
      jumpToLatest: vi.fn(),
      refresh: vi.fn(),
      openMessage: vi.fn(async () => true),
    } as unknown as ConversationProps["history"],
    reply: null,
    onScroll: vi.fn(),
    onCreate: vi.fn(),
    onDraft: vi.fn(() => 0),
    onRoutineResults: vi.fn(),
    onHideRoutineRuns: vi.fn(),
    startFormSend: vi.fn(() => () => {}),
    settleFormSend: vi.fn(),
    ...overrides,
  };
}
