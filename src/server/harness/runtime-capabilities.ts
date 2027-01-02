import { imageTool } from "../household-routing.js";
import type { RoutingSettings } from "../../shared/provider-accounts.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import type {
  Capabilities,
  Capability,
  HarnessOption,
  RealtimeSessionInput,
  RuntimeStatus,
} from "../../shared/types.js";
import type { TalkSession, TalkVoice, VoiceTranscript } from "../../shared/voice.js";
import type { VoiceAudio } from "../voice.js";
import type { HarnessDriver } from "./driver.js";

const supported = (value: boolean, reason?: string): Capability =>
  reason !== undefined ? { supported: value, reason } : { supported: value };

export interface HarnessVoiceDelegate {
  liveVoice(): Promise<Capability>;
  realtimeSession?(input: RealtimeSessionInput): Promise<TalkSession>;
  transcribeVoice?(botId: string, input: { mime: string; data: Buffer }): Promise<VoiceTranscript>;
  synthesizeVoice?(botId: string, text: string, voice?: TalkVoice): Promise<VoiceAudio>;
}

/** Dependencies required to report harness status, capabilities, and canonical submit eligibility. */
export interface HarnessRuntimeCapabilitiesOptions {
  registered: readonly HarnessDriver[];
  voice?: HarnessVoiceDelegate | undefined;
  images: () => { mode: RoutingSettings["images"]; openai: boolean };
  isClosed: () => boolean;
  getBot: (botId: string) => ManagedBotRecord | undefined;
  requireBot: (botId: string) => ManagedBotRecord;
  driverFor: (bot: ManagedBotRecord) => HarnessDriver | undefined;
  hasActiveTurn: (botId: string) => boolean;
  probeAll: () => Promise<HarnessOption[]>;
  reprobe: () => Promise<HarnessOption[]>;
}

/** Status, capability matrix, and canonical-submit checks for the native harness runtime. */
export interface HarnessRuntimeCapabilities {
  status: () => Promise<RuntimeStatus>;
  reconnect: () => Promise<RuntimeStatus>;
  capabilities: (botId?: string) => Promise<Capabilities>;
  canonicalSubmit: (botId?: string) => Promise<boolean>;
}

/** Creates the runtime status and capability evaluator backed by registered drivers and probes. */
export function createHarnessRuntimeCapabilities({
  registered,
  voice,
  images: imageSettings,
  isClosed,
  getBot,
  requireBot,
  driverFor,
  hasActiveTurn,
  probeAll,
  reprobe,
}: HarnessRuntimeCapabilitiesOptions): HarnessRuntimeCapabilities {
  async function currentStatus(probes = probeAll): Promise<RuntimeStatus> {
    if (isClosed()) return { connected: false, code: "closed" as const };
    if (!registered.length) return { connected: false, code: "not_configured" as const };
    const results = await probes();
    return isClosed()
      ? { connected: false, code: "closed" as const }
      : {
          connected: true,
          code: "ready" as const,
          ...(!results.some(({ available }) => available) && {
            detail: "No registered harness passed its availability probe.",
          }),
        };
  }

  return {
    status: () => currentStatus(),
    reconnect: () => currentStatus(reprobe),
    async canonicalSubmit(botId?: string) {
      if (isClosed() || botId === undefined) return false;
      const bot = getBot(botId);
      if (!bot) return false;
      const driver = driverFor(bot);
      // Only steering-capable harnesses pass `conversation-routes`'s `if (steering || fast)`
      // steering capability check, and only idle bots should bypass the busy-state check so active
      // turns on steering harnesses still route through `runtime.steer`.
      return Boolean(driver?.capabilities.nativeSteering && !hasActiveTurn(botId));
    },
    async capabilities(botId?: string) {
      const closed = isClosed();
      const driver = botId === undefined ? registered[0] : driverFor(requireBot(botId));
      const configured = !!driver && !closed;
      const settings = closed ? undefined : imageSettings();
      const images = driver && settings && imageTool(driver.id, settings.mode, settings.openai);
      return {
        chat: supported(configured),
        steering: supported(configured && driver.capabilities.nativeSteering),
        queueManagement: supported(true),
        uploads: supported(configured),
        // `download` serves every file this runtime signed, so a chat can open its attachments.
        generatedFiles: supported(!closed),
        botConfiguration: supported(registered.length > 0 && !closed),
        skills: supported(!closed),
        routines: supported(!closed),
        durableEvents: supported(true),
        idempotency: supported(true),
        imageGeneration: supported(
          Boolean(images),
          !closed && !images
            ? settings?.mode === "native_only"
              ? "Choose a harness with native image generation."
              : "Configure OPENAI_API_KEY to enable image generation."
            : undefined,
        ),
        stop: supported(configured),
        avatarMetadata: supported(false),
        liveVoice: !closed && voice ? await voice.liveVoice() : supported(false),
      };
    },
  };
}
