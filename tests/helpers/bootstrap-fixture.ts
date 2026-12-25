import type { Bootstrap, Capabilities } from "../../src/shared/types";

/**
 * Complete bootstrap capabilities with a fresh object per call. `queueManagement` and `liveVoice`
 * default to unsupported so strict fetch mocks only see queue or talk requests when a test opts in.
 */
export const allCapabilities = (overrides?: Partial<Capabilities>): Bootstrap["capabilities"] => ({
  chat: { supported: true },
  steering: { supported: true },
  queueManagement: { supported: false },
  uploads: { supported: true },
  generatedFiles: { supported: true },
  botConfiguration: { supported: true },
  skills: { supported: true },
  routines: { supported: true },
  durableEvents: { supported: true },
  idempotency: { supported: true },
  imageGeneration: { supported: true },
  stop: { supported: true },
  avatarMetadata: { supported: true },
  liveVoice: { supported: false },
  ...overrides,
});
