// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../../src/client-api";
import { ProviderAccountsPanel } from "../../src/components/ProviderAccountsPanel";
import type {
  HouseholdRouting,
  ProviderAccountsOverview,
} from "../../src/shared/provider-accounts";
import { unconfiguredClientApi } from "../helpers/request-mock";
import { button, click, mountRoot } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

const base = "deepseek/deepseek-v4.1-flash";
const dated = base + "-1214";
const routing: HouseholdRouting = {
  fallbacks: null,
  serverDefault: { harness: "pi", provider: "openrouter", model: base },
  images: "prefer_native",
  openaiConfigured: false,
  xaiConfigured: true,
};
const router = {
  id: "router",
  label: "Family",
  source: "stored_key",
  vendor: "openrouter",
  state: "connected",
  scope: "household",
  mine: false,
  canManage: true,
  usedBy: 0,
} as const;
const overview: ProviderAccountsOverview = {
  canManageHousehold: true,
  routing,
  accounts: [
    { ...router, harnesses: ["opencode"] },
    {
      ...router,
      harnesses: ["opencode"],
      id: "personal",
      label: "My key",
      scope: "personal",
      mine: true,
    },
    {
      ...router,
      harnesses: ["opencode"],
      id: "disabled",
      label: "Expired key",
      state: "signed_out",
    },
    {
      ...router,
      harnesses: ["grok"],
      id: "shared",
      label: "Family login",
      source: "cli_login",
      signInFor: "shared",
    },
  ],
  methods: [
    {
      harness: "opencode",
      displayName: "OpenCode",
      vendor: "openrouter",
      cliAvailable: true,
      sources: ["stored_key"],
      capabilities: { mcp: true, imageInput: true, reasoning: false, speed: false },
    },
    {
      harness: "grok",
      displayName: "Grok",
      vendor: "xai",
      cliAvailable: true,
      sources: ["cli_login"],
      capabilities: {
        mcp: true,
        imageInput: true,
        reasoning: true,
        speed: false,
        resume: true,
        steering: true,
        nativeImages: "image_gen",
        nativeVideo: "image_to_video / reference_to_video",
      },
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/provider-accounts") return overview;
    if (
      path.startsWith("/models?") &&
      path.includes("credentialId=router") &&
      path.includes("harness=opencode") &&
      path.includes("shared=1")
    )
      return {
        providers: [
          {
            id: "openrouter",
            name: "OpenRouter",
            harness: "opencode",
            authenticated: true,
            connection: { state: "connected", accountId: "router" },
            models: [base, dated].map((id) => ({ id, name: "DeepSeek Flash", available: true })),
          },
        ],
      };
    return unconfiguredClientApi("GET", path);
  });
});
async function open() {
  const { render, container } = mountRoot();
  await render(createElement(ProviderAccountsPanel, { userId: "one" }));
  return container;
}
const edit = () =>
  act(async () =>
    document
      .querySelector<HTMLButtonElement>('button[aria-label="Edit household defaults"]')!
      .click(),
  );
const select = (name: string, value: string) =>
  act(async () => {
    const control = document.querySelector<HTMLSelectElement>("#" + name)!;
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
it("shows harness features and API billing to members without exposing household defaults", async () => {
  vi.mocked(api).mockResolvedValueOnce({ ...overview, canManageHousehold: false });
  const panel = await open();
  expect(panel.textContent).not.toContain(base);
  expect(panel.textContent).not.toContain("Household defaults");
  const rows = panel.querySelectorAll(".provider-cli-row");
  expect(rows[0]?.textContent).toContain("Image input");
  expect(rows[0]?.textContent).not.toContain("Reasoning");
  expect(rows[1]?.textContent).toContain("Reasoning");
  expect(rows[1]?.textContent).toContain("Steering");
  expect(rows[1]?.textContent).toContain("Resume");
  expect(rows[1]?.textContent).toContain("image_to_video");
  expect(rows[1]?.textContent).toContain("image_gen");
  expect(panel.textContent).toContain("OpenAI API");
  expect(panel.textContent).toContain("Live Talk");
  expect(panel.textContent).toContain("transcription");
});
it("keeps a failed edit and patches only image generation on retry", async () => {
  const panel = await open();
  await edit();
  expect(button("Save defaults").disabled).toBe(true);
  await select("image-generation", "openai");
  expect(panel.textContent).toContain("OpenAI API key");
  await select("image-generation", "native_only");
  vi.mocked(write)
    .mockRejectedValueOnce(new Error("Try again later"))
    .mockResolvedValueOnce({ ...routing, images: "native_only" });
  await click("Save defaults");
  expect(panel.textContent).toContain("Try again later");
  expect(panel.querySelector<HTMLSelectElement>("#image-generation")!.value).toBe("native_only");
  await click("Save defaults");
  expect(write).toHaveBeenLastCalledWith(
    "/provider-accounts/routing",
    { images: "native_only" },
    "PATCH",
  );
  expect(panel.textContent).toContain("Defaults saved");
  expect(panel.textContent).toContain("Native only");
});
it("uses the exact dated model ID with a household account and distinguishes off from inherited", async () => {
  const panel = await open();
  expect(panel.textContent).toContain(base);
  await edit();
  await click("Add fallback");
  const accounts = panel.querySelector("#fallback-account")!;
  expect(accounts.textContent).toContain("Family login");
  expect(accounts.textContent).not.toMatch(/My key|Expired key/);
  await select("fallback-account", "opencode:router");
  await click("DeepSeek Flash" + dated);
  const order = [
    { harness: "opencode", provider: "openrouter", credentialId: "router", model: dated },
  ];
  for (const fallbacks of [order, [], null]) {
    if (fallbacks !== order) {
      await edit();
      await click(fallbacks === null ? "Use server default" : "Turn off fallbacks");
    }
    vi.mocked(write).mockResolvedValueOnce({ ...routing, fallbacks });
    await click("Save defaults");
    expect(write).toHaveBeenLastCalledWith("/provider-accounts/routing", { fallbacks }, "PATCH");
    expect(panel.textContent).toContain(
      fallbacks === order ? dated : fallbacks === null ? base : "Off",
    );
  }
});
