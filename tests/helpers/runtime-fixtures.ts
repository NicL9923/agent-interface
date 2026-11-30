import type { Bot, Capabilities, Conversation, Routine } from "../../src/shared/types.js";
import type {
  ExperienceOperation,
  ExperienceRequest,
  ExperienceRequester,
  ExperienceResult,
  ProfileMemory,
  RoutineRunReceipt,
} from "../../src/shared/experience.js";

export const botFixture = (changes: Partial<Bot> = {}): Bot => ({
  id: "shared",
  name: "Shared",
  model: "test",
  shared: true,
  activity: "idle",
  ...changes,
});
export const conversationFixture = (changes: Partial<Conversation> = {}): Conversation => ({
  botId: "shared",
  messages: [],
  activity: { state: "idle" },
  files: [],
  ...changes,
});
export const routineFixture = (changes: Partial<Routine> = {}): Routine => ({
  id: "routine",
  botId: "shared",
  name: "Routine",
  prompt: "Report",
  schedule: "0 7 * * *",
  enabled: true,
  ...changes,
});
export function capabilitiesFixture(changes: Partial<Capabilities> = {}): Capabilities {
  const unsupported = { supported: false };
  return {
    chat: unsupported,
    steering: unsupported,
    queueManagement: unsupported,
    uploads: unsupported,
    generatedFiles: unsupported,
    botConfiguration: unsupported,
    skills: unsupported,
    routines: unsupported,
    durableEvents: unsupported,
    idempotency: unsupported,
    imageGeneration: unsupported,
    stop: unsupported,
    avatarMetadata: unsupported,
    liveVoice: unsupported,
    ...changes,
  };
}
export const memoryFixture = (changes: Partial<ProfileMemory> = {}): ProfileMemory => ({
  botId: "ranch",
  profile: "ranch",
  scope: "profile",
  owner: "WildBots",
  documents: [
    {
      target: "memory",
      label: "Assistant notes",
      revision: "a".repeat(64),
      enabled: true,
      entries: [],
      charLimit: 2000,
      charCount: 0,
    },
    {
      target: "user",
      label: "About you",
      revision: "b".repeat(64),
      enabled: true,
      entries: [],
      charLimit: 1000,
      charCount: 0,
    },
  ],
  notice: "Shared profile memory.",
  ...changes,
});
export const runReceiptFixture = (changes: Partial<RoutineRunReceipt> = {}): RoutineRunReceipt => ({
  botId: "ranch",
  routineId: "routine",
  requestId: "request",
  status: "accepted",
  startedAt: "2026-10-01T00:00:00Z",
  ...changes,
});

/** Each callback must return its operation's result. Unconfigured operations fail at their name. */
function configured<T>(handler: T | undefined, operation: string): T {
  if (!handler) throw new Error(`Runtime fixture ${operation} was not configured.`);
  return handler;
}
export type ExperienceHandlers = {
  [O in ExperienceOperation]?: (
    input: ExperienceRequest<O>,
  ) => ExperienceResult<O> | Promise<ExperienceResult<O>>;
};
export function experienceRequester(handlers: ExperienceHandlers): ExperienceRequester {
  function request<R extends ExperienceRequest>(
    input: R,
  ): Promise<ExperienceResult<R["operation"]>>;
  async function request(input: ExperienceRequest): Promise<ExperienceResult<ExperienceOperation>> {
    switch (input.operation) {
      case "search":
        return configured(handlers.search, input.operation)(input);
      case "history":
        return configured(handlers.history, input.operation)(input);
      case "usage":
        return configured(handlers.usage, input.operation)(input);
      case "routine_results":
        return configured(handlers.routine_results, input.operation)(input);
      case "routine_output":
        return configured(handlers.routine_output, input.operation)(input);
      case "memory":
        return configured(handlers.memory, input.operation)(input);
      case "save_memory":
        return configured(handlers.save_memory, input.operation)(input);
      case "delete_memory":
        return configured(handlers.delete_memory, input.operation)(input);
      case "model_names":
        return configured(handlers.model_names, input.operation)(input);
      case "preview":
        return configured(handlers.preview, input.operation)(input);
      case "run":
        return configured(handlers.run, input.operation)(input);
      case "run_receipt":
        return configured(handlers.run_receipt, input.operation)(input);
    }
  }
  return request;
}
