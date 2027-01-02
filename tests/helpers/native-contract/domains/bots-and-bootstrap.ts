import { createHash } from "node:crypto";
import { multipart } from "../fixtures.js";
import { HOUSEHOLD_AVATAR, PREFERENCES, type ContractDomain } from "../harness.js";
import {
  createPantryBot,
  injectJson,
  seedBotsAndMessages,
  seedHouseholdProfile,
  startActiveGardenTurn,
  startActiveHouseholdTurn,
  uploadPantryFile,
} from "../scenarios.js";

export const botsAndUploadsDomain: ContractDomain = {
  name: "bots, profiles, and uploads",
  fixtures: [
    "bot-avatar",
    "bot-voice",
    "bot-update",
    "bot-detail",
    "bot-upload",
    "bot-upload-chunk",
    "bot-upload-complete",
    "bot-inference",
    "bot-inference-save",
    "bot-skills",
    "bot-create",
    "bot-avatar-wisp",
  ],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await ctx.record("bot-avatar", "PUT", "/api/bots/household/avatar", HOUSEHOLD_AVATAR);
    await ctx.record("bot-voice", "PUT", "/api/bots/household/voice", { voice: "sage" });
    ctx.store.managedBots.upsertCredential({
      id: "cred-openrouter",
      label: "OpenRouter",
      kind: "api_key",
      vendor: "openrouter",
      source: "host_env",
      envVar: "OPENROUTER_API_KEY",
      allowedHarnesses: ["opencode"],
    });
    await ctx.record("bot-update", "PATCH", "/api/bots/household", {
      confirmModel: true,
      name: "Household",
      description: "Plans meals and errands",
      instructions: "Be concise.",
      model: "claude-sonnet",
      provider: "anthropic",
      fallbacks: [
        {
          harness: "opencode",
          provider: "openrouter",
          model: "deepseek/deepseek-v4.1-flash",
          credentialId: "cred-openrouter",
        },
      ],
      enabledMcpServers: ["calendar"],
      shared: true,
    });
    await ctx.record("bot-detail", "GET", "/api/bots/household");

    await uploadPantryFile(ctx, "bot-upload");
    const chunks = ["a".repeat(1024 * 1024), "end"];
    const checksums = chunks
      .map((body) => createHash("sha256").update(body).digest("hex"))
      .join(",");
    for (const [index, bytes] of chunks.entries()) {
      const part = multipart("file", "large.txt", "text/plain", bytes);
      await ctx.record(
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

    await ctx.record("bot-inference", "GET", "/api/bots/household/inference");
    await ctx.record("bot-inference-save", "PATCH", "/api/bots/household/inference", {
      reasoning: "high",
    });
    await ctx.record("bot-skills", "GET", "/api/bots/household/skills");

    await createPantryBot(ctx, "bot-create");
    await ctx.record("bot-avatar-wisp", "PUT", "/api/bots/pantry/avatar", {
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
  },
};

export const bootstrapAndLiveActivityDomain: ContractDomain = {
  name: "bootstrap and live activity",
  fixtures: ["bootstrap", "live-activity-register", "live-activity"],
  async run(ctx) {
    await seedBotsAndMessages(ctx);
    await seedHouseholdProfile(ctx);
    await injectJson(ctx, "GET", "/api/models?botId=household");
    const uploadedFile = await uploadPantryFile(ctx);
    await startActiveHouseholdTurn(ctx, uploadedFile);
    await startActiveGardenTurn(ctx);

    await ctx.record("bootstrap", "GET", "/api/bootstrap?roster=lean&activity=1");

    // Live Activity shows Garden waiting (needs user) and Household working.
    ctx.store.personalState.savePreferences("local-one", {
      ...PREFERENCES,
      followBots: ["garden"],
    });
    await ctx.record("live-activity-register", "PUT", "/api/native/live-activity", {
      deviceId: "8F0C2F6E-1D7A-4D35-9B53-3C1E6E2F9A10",
      token: "ab".repeat(32),
      botIds: ["household"],
    });
    await ctx.record("live-activity", "GET", "/api/native/live-activity");
  },
};
