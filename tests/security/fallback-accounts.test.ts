import { afterEach, expect, it, vi } from "vitest";
import { withContractHarness } from "../helpers/native-contract/harness.js";
import { seedBotsAndMessages } from "../helpers/native-contract/scenarios.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const target = {
  harness: "opencode",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash",
  credentialId: "member-key",
};
const input = {
  name: "Garden",
  instructions: "Help with gardening.",
  model: "gpt-mini",
  harness: "codex",
  credentialId: "cred-codex",
  shared: false,
};
it("checks each fallback account against the caller on create and update without exposing private ids", async () => {
  await withContractHarness(undefined, async (ctx) => {
    await seedBotsAndMessages(ctx);
    ctx.store.managedBots.upsertCredential({
      id: target.credentialId,
      label: "private",
      vendor: "openrouter",
      kind: "api_key",
      ownerId: "local-two",
      allowedHarnesses: ["opencode"],
    });
    for (const method of ["POST", "PATCH"] as const) {
      for (const credentialId of [target.credentialId, "unknown-key"]) {
        const response = await ctx.app.inject({
          method,
          url: method === "POST" ? "/api/bots" : "/api/bots/garden",
          headers: { authorization: ctx.authorization },
          payload: { ...input, fallbacks: [{ ...target, credentialId }] },
        });
        expect(response.statusCode).toBe(400);
        expect(response.body).toContain("Choose a provider account that still exists");
        expect(response.body).not.toContain(credentialId);
      }
    }
    expect(ctx.store.managedBots.getManagedBot("garden")?.fallbacks).toBeUndefined();
  });
});
it("accepts a pinned private key for its owner only and keeps the assistant private on rejected sharing", async () => {
  await withContractHarness(undefined, async (ctx) => {
    await seedBotsAndMessages(ctx);
    ctx.store.managedBots.upsertCredential({
      id: target.credentialId,
      label: "private",
      vendor: "openrouter",
      kind: "api_key",
      ownerId: "local-one",
      allowedHarnesses: ["opencode"],
    });
    const patch = (fields: object) =>
      ctx.app.inject({
        method: "PATCH",
        url: "/api/bots/garden",
        headers: { authorization: ctx.authorization },
        payload: { ...input, ...fields },
      });
    for (const fallbacks of [
      [target, target, target, target],
      [null],
      [{ ...target, model: " " }],
      [{ ...target, harness: "other" }],
      [{ ...target, credentialId: "" }],
      [{ ...target, provider: null }],
    ]) {
      const invalid = await patch({ fallbacks });
      expect(invalid.statusCode).toBe(400);
    }
    const saved = await patch({ fallbacks: [target] });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().fallbacks).toEqual([target]);
    const share = await patch({ shared: true });
    expect(share.statusCode).toBe(400);
    expect(share.body).toContain("household API key");
    expect(ctx.store.presentations.presentation("garden").shared).toBe(false);
    expect((await patch({ fallbacks: [] })).json().fallbacks).toEqual([]);
    expect((await patch({ fallbacks: null })).json().fallbacks).toBeNull();
  });
});

it("hides a shared sign-in from other members and protects a hidden order on PATCH", async () => {
  await withContractHarness(undefined, async (ctx) => {
    await seedBotsAndMessages(ctx);
    const existing = ctx.store.managedBots.getManagedBot("household")!;
    ctx.store.managedBots.upsertCredential({
      id: "hidden-login",
      kind: "subscription",
      source: "cli_login",
      ownerId: "local-two",
      label: "Shared login",
      allowedHarnesses: ["codex"],
      vendor: "openai",
    });
    ctx.store.managedBots.upsertManagedBot({
      ...existing,
      fallbacks: [
        { harness: "codex", provider: "openai", model: "second", credentialId: "hidden-login" },
      ],
    });
    const headers = { authorization: ctx.authorization };
    for (const url of ["/api/bots/household", "/api/bots"]) {
      const result = await ctx.app.inject({ url, headers });
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toContain("hidden-login");
    }
    for (const fallbacks of [[], null]) {
      const result = await ctx.app.inject({
        method: "PATCH",
        url: "/api/bots/household",
        headers,
        payload: { ...input, shared: true, fallbacks },
      });
      expect(result.statusCode, result.body).toBe(400);
      expect(result.body).not.toContain("hidden-login");
    }
    expect(ctx.store.managedBots.getManagedBot("household")?.fallbacks?.[0]?.credentialId).toBe(
      "hidden-login",
    );
  });
});
