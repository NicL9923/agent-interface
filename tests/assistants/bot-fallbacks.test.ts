// @vitest-environment jsdom
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../../src/client-api";
import type { Bootstrap } from "../../src/shared/types";
import { bot, bootstrap, createBotSettingsHarness } from "../helpers/bot-settings-harness";
import { button, click, typeInto, waitForUi } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

const h = createBotSettingsHarness();
const primary = { ...bot, harness: "codex", provider: "openai", model: "astra" };
const backup = {
  harness: "opencode",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash",
  credentialId: "router",
} as const;
const second = { ...backup, model: "z-ai/glm-5.3-flash" };
const boot: Bootstrap = {
  ...bootstrap,
  bots: [primary],
  harnesses: ["codex", "opencode", "pi"].map((id) => ({ id, available: true })),
};
const household = {
  id: "router",
  scope: "household",
  harnesses: ["opencode", "pi"],
  source: "stored_key",
  state: "connected",
  label: "Family key",
  vendor: "openrouter",
};
const accounts = [
  household,
  { ...household, id: "personal", label: "My key", scope: "personal", mine: true },
  { ...household, id: "expired", label: "Expired", state: "signed_out" },
  {
    ...household,
    id: "openai",
    label: "Shared login",
    vendor: "openai",
    source: "cli_login",
    harnesses: ["codex"],
  },
];
const catalog = (harness: string) => {
  const codex = harness === "codex";
  return {
    harness,
    providers: [
      {
        id: codex ? "openai" : "openrouter",
        name: codex ? "OpenAI" : "OpenRouter",
        harness,
        authenticated: true,
        connection: { state: "connected", accountId: codex ? "openai" : "router" },
        models: codex
          ? [{ id: "astra", name: "Astra", available: true }]
          : [
              { id: backup.model, name: "DeepSeek Flash", available: true },
              { id: second.model, name: "GLM Flash", available: true },
            ],
      },
    ],
  };
};
beforeEach(() => {
  h.serve("/provider-accounts", { accounts });
  h.serve("/models", (path: string) =>
    catalog(new URL(path, "https://test").searchParams.get("harness") ?? "codex"),
  );
  h.serveWrite("PATCH /bots/shared");
});
const namedClick = (label: string) =>
  act(async () =>
    h.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
  );
const openFallbacks = () =>
  act(async () => {
    const summary = Array.from(h.container.querySelectorAll("summary")).find((item) =>
      item.textContent?.includes("Fallback models"),
    );
    expect(summary, "fallback controls in Behavior").toBeDefined();
    summary!.click();
  });
const picker = () => h.container.querySelector<HTMLSelectElement>("#fallback-account")!;
const chooseAccount = async (label: string) => {
  const select = picker();
  const item = Array.from(select.options).find((o) => o.textContent?.includes(label))!;
  await act(async () => {
    select.value = item.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
it("previews the household default, orders account-bound backups and keeps the draft when saving fails", async () => {
  await h.open({
    bot: {
      ...primary,
      fallbacks: null,
      fallbackCount: 3,
      fallbackDefault: { harness: "pi", provider: "openrouter", model: backup.model },
    },
    bootstrap: boot,
  });
  await openFallbacks();
  expect(h.container.textContent).toContain(backup.model + " + 2 more");
  await click("Add fallback");
  expect(picker().textContent).not.toMatch(/My key|Expired/);
  await chooseAccount("OpenCode");
  expect(
    vi
      .mocked(api)
      .mock.calls.some(
        ([path]) =>
          path.includes("credentialId=router") &&
          path.includes("harness=opencode") &&
          path.includes("shared=1"),
      ),
  ).toBe(true);
  await click("DeepSeek Flash" + backup.model);
  await click("Add fallback");
  await chooseAccount("OpenCode");
  const dialog = picker().closest("dialog")!;
  expect(
    button("DeepSeek Flash" + backup.model + "Already in the fallback order", dialog).disabled,
  ).toBe(true);
  await click("GLM Flash" + second.model, dialog);
  await namedClick("Move fallback 2 up");
  vi.mocked(write).mockRejectedValueOnce(new Error("Save unavailable"));
  await click("Save changes");
  expect(h.container.textContent).toContain("Save unavailable");
  await click("Save changes");
  expect(write).toHaveBeenLastCalledWith(
    "/bots/shared",
    expect.objectContaining({ fallbacks: [second, backup] }),
    "PATCH",
  );
});
it("blocks the primary even when selected from a new account and never saves incomplete changes", async () => {
  await h.open({ bot: primary, bootstrap: boot });
  await openFallbacks();
  await click("Add fallback");
  await chooseAccount("Codex");
  const dialog = picker().closest("dialog")!;
  expect(button("AstraPrimary model", dialog).disabled).toBe(true);
  await namedClick("Cancel fallback");
  expect(h.saveButton().disabled).toBe(true);
});
it("distinguishes disabling an existing order from returning to the household default", async () => {
  await h.open({ bot: { ...primary, fallbacks: [backup] }, bootstrap: boot });
  await openFallbacks();
  await namedClick("Remove fallback 1");
  await click("Save changes");
  expect(write).toHaveBeenCalledWith(
    "/bots/shared",
    expect.objectContaining({ fallbacks: [] }),
    "PATCH",
  );
  await click("Use household default");
  await act(async () => h.saveButton().click());
  expect(write).toHaveBeenLastCalledWith(
    "/bots/shared",
    expect.objectContaining({ fallbacks: null }),
    "PATCH",
  );
});
it("allows a personal backup when creating a personal assistant", async () => {
  h.serve("/provider-accounts", {
    accounts,
    canManageHousehold: true,
    routing: {
      fallbacks: [backup, second],
      serverDefault: null,
      images: "native_only",
      openaiConfigured: false,
      xaiConfigured: false,
    },
  });
  await h.render({ bot: "new", bootstrap: boot, personal: true });
  await typeInto(h.container.querySelector<HTMLInputElement>("#create-name")!, "Maple");
  await click("Next");
  await openFallbacks();
  expect(h.container.textContent).toContain(backup.model + " + 1 more");
  expect(h.container.textContent).toContain("Personal assistants skip sign-ins");
  await click("Add fallback");
  await chooseAccount("OpenCode · My key");
  await click("DeepSeek Flash" + backup.model);
  h.serveWrite("POST /bots", { ...primary, id: "maple" });
  h.serveWrite("PUT /bots/maple/avatar");
  await click("Create");
  expect(write).toHaveBeenCalledWith(
    "/bots",
    expect.objectContaining({
      shared: false,
      fallbacks: [{ ...backup, credentialId: "personal" }],
    }),
  );
});

it("keeps another member's hidden order when saving unrelated changes", async () => {
  await h.open({ bot: { ...primary, fallbackDefault: null }, bootstrap: boot });
  await openFallbacks();
  expect(h.container.textContent).toContain("Account details hidden");
  expect(h.container.querySelector("#fallback-models button")).toBeNull();
  await h.editInstructions();
  await click("Save changes");
  expect(write).toHaveBeenCalledWith(
    "/bots/shared",
    expect.objectContaining({ instructions: "Rewritten from scratch" }),
    "PATCH",
  );
  expect(vi.mocked(write).mock.calls.at(-1)?.[1]).not.toHaveProperty("fallbacks");
});

it("limits the Pi catalog to the selected account's vendor, including favorites", async () => {
  const other = { provider: "anthropic", model: "claude-test", harness: "pi" };
  const pi = catalog("pi");
  pi.providers.push({
    ...pi.providers[0]!,
    id: "anthropic",
    name: "Anthropic",
    models: [{ id: other.model, name: "Claude Test", available: true }],
  });
  h.serve("/models", (path: string) => (path.includes("harness=pi") ? pi : catalog("codex")));
  await h.open({
    bot: { ...primary, fallbacks: null },
    bootstrap: { ...boot, preferences: { ...boot.preferences, modelFavorites: [other] } },
  });
  await openFallbacks();
  await click("Add fallback");
  await chooseAccount("Pi · Family key");
  const dialog = picker().closest("dialog")!;
  expect(dialog.textContent).not.toContain("Claude Test");
  await click("GLM Flash" + second.model, dialog);
  await click("Save changes");
  expect(write).toHaveBeenCalledWith(
    "/bots/shared",
    expect.objectContaining({ fallbacks: [{ ...second, harness: "pi" }] }),
    "PATCH",
  );
});

it("loads OpenCode for primary selection and prevents making a fallback the primary", async () => {
  const all = {
    ...catalog("codex"),
    providers: [...catalog("codex").providers, ...catalog("opencode").providers],
  };
  h.serve("/models", (path: string) => (path.includes("scope=all") ? all : catalog("opencode")));
  await h.open({ bot: { ...primary, fallbacks: [backup] }, bootstrap: boot });
  const rows = Array.from(h.container.querySelectorAll<HTMLButtonElement>("[aria-pressed]"));
  expect(rows.find((item) => item.textContent?.includes("DeepSeek Flash"))?.disabled).toBe(true);
  const next = rows.find((item) => item.textContent?.includes("GLM Flash"))!;
  await act(async () => next.click());
  await click("Save changes");
  const updated = vi.mocked(write).mock.calls[0]?.[1];
  expect(updated).toMatchObject(second);
  expect(updated).not.toHaveProperty("fallbacks");
});

it("connects OpenRouter from the fallback picker without submitting the parent form or changing the primary", async () => {
  const overview = {
    accounts: [] as typeof accounts,
    canManageHousehold: true,
    methods: [
      {
        harness: "opencode",
        displayName: "OpenCode",
        sources: ["stored_key"],
        vendor: "openrouter",
        cliAvailable: true,
      },
    ],
  };
  h.serve("/provider-accounts", () => overview);
  h.serveWrite("POST /provider-accounts", () => {
    overview.accounts.push(household);
    return { account: household };
  });
  await h.open({ bot: { ...primary, fallbacks: null }, bootstrap: boot });
  await h.editInstructions();
  await openFallbacks();
  await click("Add fallback");
  await click("Connect another account");
  await waitForUi(() => expect(document.querySelector('input[type="password"]')).not.toBeNull());
  const key = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  const connect = key.closest("dialog")!;
  expect(connect.textContent).toContain("OpenRouter API key");
  await typeInto(key, "test-only-secret");
  expect(connect.textContent).toContain("Owned by the household");
  expect(connect.textContent).not.toContain("Personal (your assistants)");
  await click("Connect", connect);
  expect(write).toHaveBeenCalledExactlyOnceWith(
    "/provider-accounts",
    expect.objectContaining({ harness: "opencode", source: "stored_key", scope: "household" }),
  );
  expect(picker().selectedOptions[0]?.textContent).toContain("Family key");
  await click("DeepSeek Flash" + backup.model);
  await click("Save changes");
  expect(write).toHaveBeenLastCalledWith(
    "/bots/shared",
    expect.objectContaining({ fallbacks: [backup], model: primary.model }),
    "PATCH",
  );
});

it("closes only the account dialog on Escape and keeps the fallback picker open", async () => {
  h.serve("/provider-accounts", {
    accounts,
    canManageHousehold: true,
    methods: [
      {
        harness: "opencode",
        displayName: "OpenCode",
        vendor: "openrouter",
        sources: ["stored_key"],
        cliAvailable: true,
      },
    ],
  });
  await h.open({ bot: { ...primary, fallbacks: null }, bootstrap: boot });
  await openFallbacks();
  await click("Add fallback");
  await click("Connect another account");
  await waitForUi(() => expect(document.querySelector('input[type="password"]')).not.toBeNull());
  const connection = document.querySelector('input[type="password"]')!.closest("dialog")!;
  await act(async () => {
    const event = new Event("cancel", { cancelable: true });
    if (connection.dispatchEvent(event)) connection.close();
  });
  expect(picker()?.closest("dialog")?.open).toBe(true);
  expect(h.onClose).not.toHaveBeenCalled();
});

it("preserves the saved order on unrelated edits after the chat picker promoted a fallback", async () => {
  await h.open({ bot: { ...primary, ...backup, fallbacks: [backup, second] }, bootstrap: boot });
  await h.editInstructions();
  await click("Save changes");
  expect(write).toHaveBeenCalledWith(
    "/bots/shared",
    expect.objectContaining({ instructions: "Rewritten from scratch" }),
    "PATCH",
  );
  expect(vi.mocked(write).mock.calls.at(-1)?.[1]).not.toHaveProperty("fallbacks");
});

it("keeps the editable inherited order after creation if the avatar needs a retry", async () => {
  await h.render({ bot: "new", bootstrap: boot, personal: true });
  await typeInto(h.container.querySelector<HTMLInputElement>("#create-name")!, "Maple");
  await click("Next");
  h.serveWrite("POST /bots", {
    ...primary,
    id: "maple",
    shared: false,
    fallbacks: null,
    fallbackDefault: backup,
  });
  h.serveWrite("PUT /bots/maple/avatar", () => {
    throw new Error("Offline");
  });
  await click("Create");
  await click("Behavior");
  await openFallbacks();
  expect(h.container.querySelector("#fallback-models summary")?.textContent).toContain(
    backup.model,
  );
  expect(button("Add fallback").disabled).toBe(false);
});
