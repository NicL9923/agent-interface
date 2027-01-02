// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProviderConnectDialog,
  providerFlowStorageKey,
} from "../../src/components/ProviderConnectDialog";
import { ProviderAccountsPanel } from "../../src/components/ProviderAccountsPanel";
import { ApiError, api, write } from "../../src/client-api";
import type { ProviderAccountsOverview } from "../../src/shared/provider-accounts";
import { click, mountRoot, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);

const overview: ProviderAccountsOverview = {
  canManageHousehold: true,
  methods: [
    {
      harness: "codex",
      displayName: "Codex",
      vendor: "openai",
      cliAvailable: true,
      cliVersion: "0.160.0",
      sources: ["cli_login", "stored_key", "host_env"],
      defaultEnvVar: "OPENAI_API_KEY",
      hostLoginDetected: true,
      hostLoginLabel: "nic@example.com",
    },
    {
      harness: "claude-code",
      displayName: "Claude Code",
      vendor: "anthropic",
      cliAvailable: true,
      cliVersion: "2.1.330",
      sources: ["cli_login", "stored_key", "host_env"],
      defaultEnvVar: "ANTHROPIC_API_KEY",
      hostLoginDetected: false,
    },
  ],
  accounts: [
    {
      id: "acc-codex",
      label: "Codex (ChatGPT)",
      vendor: "openai",
      harnesses: ["codex"],
      source: "cli_login",
      useHostHome: true,
      scope: "personal",
      mine: true,
      state: "connected",
      accountLabel: "nic@example.com",
      usedBy: 2,
      canManage: true,
    },
  ],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      if (!this.open) return;
      this.open = false;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    },
  });
  vi.clearAllMocks();
  vi.mocked(api).mockResolvedValue(overview);
  vi.mocked(write).mockResolvedValue({});
  ({ container, root } = mountRoot());
});

it("opens a Grok 2 browser sign-in without a code or ChatGPT instructions", async () => {
  const url = "https://cursor.com/api/auth/login?redirect_uri=fixture";
  const flow = {
    flowId: "grok-browser-flow-123456789",
    kind: "device_code" as const,
    status: "pending" as const,
    url,
    message: "Sign in to Grok.",
    accountId: "acc-grok",
  };
  const methods = [
    {
      ...overview.methods[0],
      harness: "grok",
      displayName: "Grok",
      vendor: "xai",
      accountSignIn: true,
      sources: ["cli_login"],
    },
  ];
  vi.mocked(api).mockImplementation(async (path) =>
    path.startsWith("/provider-accounts/flows/")
      ? flow
      : { ...overview, methods, signInAccounts: { mine: true, shared: false } },
  );
  vi.mocked(write).mockResolvedValueOnce({
    account: { ...overview.accounts[0], id: flow.accountId, state: "signed_out" },
    flow,
  });
  await act(async () =>
    root.render(
      createElement(ProviderConnectDialog, {
        harness: "grok",
        onClose: vi.fn(),
        onConnected: vi.fn(),
      }),
    ),
  );
  await click("Start sign-in", container);
  expect(container.querySelector("a")?.getAttribute("href")).toBe(url);
  expect(container.textContent).toContain("Sign in to Grok");
  expect(container.textContent).not.toMatch(/code|ChatGPT|OpenAI/i);
});

describe("ProviderConnectDialog", () => {
  it("resets a household key choice before connecting a host variable", async () => {
    vi.mocked(write).mockResolvedValueOnce({ account: overview.accounts[0] });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "codex",
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    const choose = (title: string) =>
      act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("[aria-pressed]")]
          .find((item) => item.textContent?.includes(title))!
          .click();
      });
    await choose("OpenAI API key");
    const scope = container.querySelector("select")!;
    await act(async () => {
      scope.value = "household";
      scope.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("Owned by the household");
    await choose("Host environment variable");
    expect(scope.value).toBe("personal");
    expect(container.textContent).toContain("Owned by you");
    await click("Connect", container);
    expect(write).toHaveBeenCalledWith("/provider-accounts", {
      harness: "codex",
      source: "host_env",
      envVar: "OPENAI_API_KEY",
      scope: "personal",
      label: "Codex (host env)",
    });
  });

  it("connects Codex via existing host sign-in in one click", async () => {
    const onConnected = vi.fn();
    const onClose = vi.fn();
    vi.mocked(write).mockResolvedValueOnce({
      account: overview.accounts[0],
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "codex",
          onClose,
          onConnected,
        }),
      ),
    );
    expect(container.textContent).toContain("Use existing Codex sign-in");
    expect(container.textContent).toContain("nic@example.com");
    expect(container.textContent).toContain("household assistants can use this sign-in");
    await click("Connect host sign-in", container);
    expect(write).toHaveBeenCalledWith(
      "/provider-accounts",
      expect.objectContaining({
        harness: "codex",
        source: "cli_login",
        useHostHome: true,
      }),
    );
    expect(onConnected).toHaveBeenCalledWith(overview.accounts[0]);
  });

  it("starts a Codex device-code login flow and displays code and sign-in link", async () => {
    const onConnected = vi.fn();
    const pendingFlow = {
      flowId: "flow-12345678901234567890",
      kind: "device_code" as const,
      status: "pending" as const,
      userCode: "ABCD-1234",
      url: "https://auth.openai.com/codex/device",
      message: "Open the link and enter the code.",
      accountId: "acc-new",
    };
    vi.mocked(api).mockImplementation(async (path: string) =>
      path.startsWith("/provider-accounts/flows/") ? pendingFlow : overview,
    );
    vi.mocked(write).mockResolvedValueOnce({
      account: { ...overview.accounts[0], id: "acc-new", state: "signed_out", useHostHome: false },
      flow: pendingFlow,
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "codex",
          onClose: vi.fn(),
          onConnected,
        }),
      ),
    );
    await act(async () =>
      container.querySelectorAll<HTMLButtonElement>(".provider-method-card").forEach((button) => {
        if (button.textContent?.includes("Sign in with ChatGPT (device code)")) button.click();
      }),
    );
    await click("Start sign-in", container);
    expect(container.textContent).toContain("ABCD-1234");
    expect(
      container.querySelector('a[href="https://auth.openai.com/codex/device"]'),
    ).not.toBeNull();
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("connects Claude with an encrypted API key and clears the secret input", async () => {
    const onConnected = vi.fn();
    const saved = {
      id: "acc-claude-key",
      label: "Claude Code API key",
      vendor: "anthropic" as const,
      harnesses: ["claude-code" as const],
      source: "stored_key" as const,
      scope: "personal" as const,
      mine: true,
      state: "connected" as const,
      keyHint: "9999",
      usedBy: 0,
      canManage: true,
    };
    vi.mocked(write).mockResolvedValueOnce({ account: saved });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "claude-code",
          onClose: vi.fn(),
          onConnected,
        }),
      ),
    );
    await act(async () =>
      container.querySelectorAll<HTMLButtonElement>(".provider-method-card").forEach((button) => {
        if (button.textContent?.includes("Anthropic API key")) button.click();
      }),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await typeInto(input, "sk-ant-secret-9999");
    await click("Connect", container);
    expect(write).toHaveBeenCalledWith(
      "/provider-accounts",
      expect.objectContaining({
        harness: "claude-code",
        source: "stored_key",
        apiKey: "sk-ant-secret-9999",
      }),
    );
    expect(onConnected).toHaveBeenCalledWith(saved);
  });

  it("hides host sign-in from non-admins and reports an error if sign-in fails to start", async () => {
    const onConnected = vi.fn();
    vi.mocked(api).mockResolvedValueOnce({
      ...overview,
      canManageHousehold: false,
    });
    vi.mocked(write).mockResolvedValueOnce({
      account: {
        ...overview.accounts[0],
        id: "acc-failed",
        state: "signed_out",
        useHostHome: false,
        detail: "Codex CLI could not start device-code login.",
      },
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "codex",
          onClose: vi.fn(),
          onConnected,
        }),
      ),
    );
    expect(container.textContent).not.toContain("Use existing Codex sign-in");
    expect(container.textContent).not.toContain("Host environment variable");
    await click("Start sign-in", container);
    expect(onConnected).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Codex CLI could not start device-code login.");
  });

  it("signs in to an assistant account by pasting the code, with no server commands", async () => {
    const pendingFlow = {
      flowId: "flow-paste-1234567890abcdef",
      kind: "paste_code" as const,
      status: "pending" as const,
      url: "https://claude.ai/oauth/authorize?state=fixture",
      message: "Open the link, sign in, then paste the code.",
      accountId: "acc-new",
    };
    vi.mocked(api).mockImplementation(async (path: string) =>
      path.startsWith("/provider-accounts/flows/")
        ? pendingFlow
        : {
            ...overview,
            signInAccounts: { mine: true, shared: true },
            methods: overview.methods.map((method) => ({ ...method, accountSignIn: true })),
          },
    );
    vi.mocked(write)
      .mockResolvedValueOnce({
        account: { ...overview.accounts[0], id: "acc-new", state: "signed_out" },
        flow: pendingFlow,
      })
      .mockResolvedValueOnce({ ...pendingFlow, message: "Checking the code." });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "codex",
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    // The server's own login serves no assistant here, so it is not offered.
    expect(container.textContent).not.toContain("Use existing Codex sign-in");
    expect(container.textContent).toContain("Sign in for my assistants");
    await act(async () =>
      container.querySelectorAll<HTMLButtonElement>(".provider-method-card").forEach((card) => {
        if (card.textContent?.includes("Sign in for shared assistants")) card.click();
      }),
    );
    await click("Start sign-in", container);
    expect(write).toHaveBeenCalledWith(
      "/provider-accounts",
      expect.objectContaining({ source: "cli_login", forShared: true }),
    );
    expect(vi.mocked(write).mock.calls[0]![1]).not.toHaveProperty("useHostHome");
    expect(container.querySelector(`a[href="${pendingFlow.url}"]`)).not.toBeNull();

    const input = container.querySelector<HTMLInputElement>(".provider-flow-box input")!;
    await typeInto(input, "  abc#123 ");
    await click("Send code", container);
    expect(write).toHaveBeenLastCalledWith(`/provider-accounts/flows/${pendingFlow.flowId}/code`, {
      code: "abc#123",
    });
    expect(input.value).toBe("");
    expect(input.disabled).toBe(true);
  });

  it("says why a subscription cannot be connected when the person has no account", async () => {
    vi.mocked(api).mockResolvedValue({
      ...overview,
      canManageHousehold: false,
      signInAccounts: { mine: false, shared: false },
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "codex",
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    expect(container.textContent).toContain("Ask whoever runs the server");
    expect(container.textContent).toContain("OpenAI API key");
    expect(container.textContent).not.toContain("Start sign-in");
  });

  it("hides isolated CLI sign-in for Antigravity while keeping host sign-in and API key options", async () => {
    vi.mocked(api).mockResolvedValue({
      ...overview,
      methods: [
        {
          harness: "antigravity",
          displayName: "Antigravity",
          vendor: "google",
          cliAvailable: true,
          cliVersion: "1.0.0",
          sources: ["cli_login", "stored_key", "host_env"],
          defaultEnvVar: "GEMINI_API_KEY",
          hostLoginDetected: true,
          hostLoginLabel: "nic@example.com",
        },
      ],
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "antigravity",
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    expect(container.textContent).toContain("Use existing Antigravity sign-in");
    expect(container.textContent).toContain("API key");
    expect(container.textContent).not.toContain("Sign in to a separate");
    expect(container.textContent).not.toContain("Start sign-in");
  });

  it("scopes flow storage by userId, clears persisted flow on checkPending approval, and guards concurrent cancelFlow", async () => {
    const pendingFlow = {
      flowId: "flow-user-1",
      kind: "device_code" as const,
      status: "pending" as const,
      userCode: "USER-1111",
      url: "https://auth.openai.com/codex/device",
      message: "Enter code.",
      accountId: "acc-u1",
    };
    const keyU1 = providerFlowStorageKey("user-1", "codex");
    const keyU2 = providerFlowStorageKey("user-2", "codex");
    expect(keyU1).not.toBe(keyU2);
    sessionStorage.setItem(keyU1, JSON.stringify(pendingFlow));

    // User 2 must NOT see user 1's persisted flow
    vi.mocked(api).mockResolvedValue(overview);
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          userId: "user-2",
          harness: "codex",
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    expect(container.textContent).not.toContain("USER-1111");

    // User 1 sees its persisted flow, and checkPending approval clears sessionStorage
    const onConnected = vi.fn();
    vi.mocked(api).mockImplementation(async (path: string) =>
      path.startsWith("/provider-accounts/flows/") ? pendingFlow : overview,
    );
    vi.mocked(write).mockResolvedValueOnce({
      ...overview.accounts[0],
      id: "acc-u1",
      state: "connected",
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          userId: "user-1",
          harness: "codex",
          onClose: vi.fn(),
          onConnected,
        }),
      ),
    );
    expect(container.textContent).toContain("USER-1111");
    await click("Refresh", container);
    expect(onConnected).toHaveBeenCalledWith(
      expect.objectContaining({ id: "acc-u1", state: "connected" }),
    );
    expect(sessionStorage.getItem(keyU1)).toBeNull();

    // Concurrent cancelFlow calls issue only one DELETE (fresh dialog mount reloads persisted flow)
    await act(async () => root.unmount());
    sessionStorage.setItem(keyU1, JSON.stringify(pendingFlow));
    let resolveDelete!: () => void;
    vi.mocked(write).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = () => resolve({});
        }),
    );
    const onClose = vi.fn();
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          userId: "user-1",
          harness: "codex",
          onClose,
          onConnected: vi.fn(),
        }),
      ),
    );
    const cancelBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Cancel sign-in",
    )!;
    await act(async () => {
      cancelBtn.click();
      cancelBtn.click();
    });
    const deleteCalls = vi
      .mocked(write)
      .mock.calls.filter(
        ([path, , method]) =>
          path === "/provider-accounts/flows/flow-user-1" && method === "DELETE",
      );
    expect(deleteCalls).toHaveLength(1);
    await act(async () => resolveDelete());
    expect(onClose).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(keyU1)).toBeNull();
  });

  it("resets/reloads flow when switching harness in the Provider select", async () => {
    const claudeFlow = {
      flowId: "flow-claude-99",
      kind: "host_command" as const,
      status: "pending" as const,
      command: "claude auth login",
      message: "Run command.",
      accountId: "acc-claude",
    };
    sessionStorage.setItem(
      providerFlowStorageKey("user-1", "claude-code"),
      JSON.stringify(claudeFlow),
    );
    vi.mocked(api).mockImplementation(async (path: string) =>
      path.startsWith("/provider-accounts/flows/") ? claudeFlow : overview,
    );
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          userId: "user-1",
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    // Initially on Codex (no pending flow)
    expect(container.textContent).not.toContain("claude auth login");
    const select = container.querySelector<HTMLSelectElement>("select")!;
    await act(async () => {
      select.value = "claude-code";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Switching to Claude loads Claude's persisted pending flow
    expect(container.textContent).toContain("claude auth login");
  });

  it("stops polling, clears storage, and holds auto sign-in when a pending flow returns 404", async () => {
    vi.useFakeTimers();
    const existingAccount = {
      ...overview.accounts[0]!,
      id: "acc-expired",
      state: "signed_out" as const,
      useHostHome: false,
    };
    const pendingFlow = {
      flowId: "flow-expired-404",
      kind: "device_code" as const,
      status: "pending" as const,
      userCode: "DEAD-4040",
      url: "https://auth.openai.com/codex/device",
      message: "Enter code.",
      accountId: existingAccount.id,
    };
    const key = providerFlowStorageKey("user-1", existingAccount.id);
    sessionStorage.setItem(key, JSON.stringify(pendingFlow));

    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === "/provider-accounts/flows/flow-expired-404") {
        throw new ApiError("Flow not found", 404);
      }
      return overview;
    });

    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          userId: "user-1",
          harness: "codex",
          existingAccount,
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );

    expect(container.textContent).toContain("This sign-in expired. Start again.");
    expect(container.textContent).not.toContain("DEAD-4040");
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(write).not.toHaveBeenCalled();

    const pollCallsBefore = vi
      .mocked(api)
      .mock.calls.filter(([path]) => path === "/provider-accounts/flows/flow-expired-404").length;
    expect(pollCallsBefore).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    const pollCallsAfter = vi
      .mocked(api)
      .mock.calls.filter(([path]) => path === "/provider-accounts/flows/flow-expired-404").length;
    expect(pollCallsAfter).toBe(1);
    expect(write).not.toHaveBeenCalled();

    // Clicking "Start again" explicitly starts a new sign-in flow.
    const freshFlow = {
      ...pendingFlow,
      flowId: "flow-fresh-200",
      userCode: "NEW-9999",
    };
    vi.mocked(api).mockImplementation(async (path: string) =>
      path === "/provider-accounts/flows/flow-fresh-200" ? freshFlow : overview,
    );
    vi.mocked(write).mockResolvedValueOnce(freshFlow);
    await click("Start again", container);
    expect(write).toHaveBeenCalledWith("/provider-accounts/acc-expired/sign-in", {});
    expect(container.textContent).toContain("NEW-9999");
  });

  it("shows a transient 502 poll error while keeping the flow alive and recovers on the next poll", async () => {
    vi.useFakeTimers();
    const onConnected = vi.fn();
    const pendingFlow = {
      flowId: "flow-transient-502",
      kind: "device_code" as const,
      status: "pending" as const,
      userCode: "TEMP-5020",
      url: "https://auth.openai.com/codex/device",
      message: "Enter code.",
      accountId: "acc-transient",
    };
    const key = providerFlowStorageKey("user-1", "codex");
    sessionStorage.setItem(key, JSON.stringify(pendingFlow));

    let polls = 0;
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === "/provider-accounts/flows/flow-transient-502") {
        polls++;
        if (polls === 1) throw new ApiError("Bad gateway", 502);
        return { ...pendingFlow, status: "approved" as const };
      }
      return overview;
    });

    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          userId: "user-1",
          harness: "codex",
          onClose: vi.fn(),
          onConnected,
        }),
      ),
    );

    expect(container.textContent).toContain("Bad gateway");
    expect(container.textContent).toContain("TEMP-5020");
    expect(sessionStorage.getItem(key)).not.toBeNull();
    expect(onConnected).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    expect(polls).toBe(2);
    expect(onConnected).toHaveBeenCalledWith(
      expect.objectContaining({ id: "acc-transient", state: "connected" }),
    );
    expect(sessionStorage.getItem(key)).toBeNull();
  });
});

describe("ProviderAccountsPanel", () => {
  it("lists connected accounts, provider CLI versions/updates, and refreshes without Check buttons", async () => {
    const withUpdates = {
      ...overview,
      methods: overview.methods.map((method) =>
        method.harness === "codex"
          ? {
              ...method,
              update: {
                latestVersion: "0.175.0",
                updateAvailable: true,
                canUpdate: true,
                state: "idle" as const,
              },
            }
          : method,
      ),
    };
    vi.mocked(api).mockResolvedValue(withUpdates);
    await act(async () => root.render(createElement(ProviderAccountsPanel, {})));
    expect(container.textContent).toContain("Codex (ChatGPT)");
    expect(container.textContent).toContain("Used by 2 assistants");
    expect(container.textContent).toContain("Connect Claude Code");
    expect(container.textContent).toContain("Update available: v0.175.0");
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (btn) => btn.textContent?.trim() === "Check",
      ),
    ).toBe(false);

    vi.mocked(write).mockResolvedValueOnce({
      message: "Updated Codex to 0.175.0.",
      method: {
        ...withUpdates.methods[0],
        cliVersion: "0.175.0",
        update: {
          latestVersion: "0.175.0",
          updateAvailable: false,
          canUpdate: true,
          state: "succeeded" as const,
        },
      },
    });
    await click("Update to v0.175.0", container);
    expect(write).toHaveBeenCalledWith("/provider-accounts/providers/codex/update", {});
    expect(container.textContent).toContain("Updated Codex to 0.175.0.");

    await click("Refresh", container);
    expect(api).toHaveBeenCalledWith("/provider-accounts?refresh=1");
  });

  it("focuses Keep account when removing, returns to Remove on keep, and avoids body after removal", async () => {
    vi.mocked(api).mockResolvedValue(overview);
    await act(async () => root.render(createElement(ProviderAccountsPanel, {})));

    await click("Remove", container);
    expect(document.activeElement?.textContent?.trim()).toBe("Keep account");

    await click("Keep account", container);
    expect(document.activeElement?.textContent?.trim()).toBe("Remove");

    await click("Remove", container);
    vi.mocked(api).mockResolvedValue({ ...overview, accounts: [] });
    vi.mocked(write).mockResolvedValueOnce({ ok: true });
    await click("Confirm remove", container);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.textContent?.trim()).toContain("Refresh");
  });
});

it("opens OpenCode directly from model accounts when the CLI is available", async () => {
  vi.mocked(api).mockResolvedValue({
    ...overview,
    methods: [
      ...overview.methods,
      {
        harness: "opencode",
        displayName: "OpenCode",
        vendor: "openrouter",
        cliAvailable: true,
        sources: ["stored_key", "host_env"],
        defaultEnvVar: "OPENROUTER_API_KEY",
      },
    ],
  });
  await act(async () => root.render(createElement(ProviderAccountsPanel, {})));
  await click("Connect OpenCode", container);
  const dialog = container.querySelector("dialog")!;
  expect(dialog.querySelector('input[type="password"]')?.closest("label")?.textContent).toContain(
    "OpenRouter API key",
  );
  const host = [...dialog.querySelectorAll("button")].find((item) =>
    item.textContent?.includes("Host environment variable"),
  )!;
  await act(async () => host.click());
  expect(
    dialog.querySelector<HTMLInputElement>('input[placeholder="OPENROUTER_API_KEY"]')?.value,
  ).toBe("OPENROUTER_API_KEY");
});

it.each([true, false])(
  "offers only the host Grok CLI login outside isolation for admin=%s",
  async (admin) => {
    vi.mocked(api).mockResolvedValueOnce({
      canManageHousehold: admin,
      methods: [
        {
          harness: "grok",
          displayName: "Grok",
          vendor: "xai",
          cliAvailable: true,
          sources: ["cli_login", "stored_key"],
          hostLoginDetected: true,
        },
      ],
      accounts: [],
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "grok",
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    expect(container.textContent?.includes("Use existing Grok sign-in")).toBe(admin);
    expect(container.textContent).not.toContain("Sign in with Grok CLI");
    expect(container.textContent).toContain("API key");
  },
);

it.each(["personal", "shared_fallback"] as const)(
  "only offers matching sign-ins when connecting a %s account",
  async (forAssistant) => {
    vi.mocked(api).mockResolvedValueOnce({
      ...overview,
      signInAccounts: { mine: true, shared: true },
      methods: [{ ...overview.methods[0], accountSignIn: true }],
    });
    await act(async () =>
      root.render(
        createElement(ProviderConnectDialog, {
          harness: "codex",
          forAssistant,
          onClose: vi.fn(),
          onConnected: vi.fn(),
        }),
      ),
    );
    const shared = forAssistant === "shared_fallback";
    expect(container.textContent?.includes("Sign in for shared assistants")).toBe(shared);
    expect(container.textContent?.includes("Sign in for my assistants")).toBe(!shared);
    vi.mocked(write).mockResolvedValueOnce({ account: overview.accounts[0] });
    await click("Start sign-in");
    expect(write).toHaveBeenCalledWith(
      "/provider-accounts",
      expect.objectContaining({ forShared: shared, scope: "personal", source: "cli_login" }),
    );
  },
);

it.each([true, false])(
  "offers Grok reauthentication outside isolation only for host accounts (host=%s)",
  async (useHostHome) => {
    vi.mocked(api).mockResolvedValue({
      ...overview,
      accounts: [
        {
          ...overview.accounts[0]!,
          useHostHome,
          label: "Grok test",
          harnesses: ["grok"],
          vendor: "xai",
          state: "signed_out",
        },
      ],
    });
    await act(async () => root.render(createElement(ProviderAccountsPanel, {})));
    expect(container.textContent).toContain("Grok test");
    expect(
      [...container.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Sign in"),
    ).toBe(useHostHome);
  },
);
