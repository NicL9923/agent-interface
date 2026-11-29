// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../src/client-api";
import { SecureRequestCard } from "../src/components/SecureRequestCard";
import { secretKey, VaultPanel } from "../src/components/VaultPanel";
import type { ProfileVault, SecureRequest } from "../src/shared/vault";
import { button, click, mountRoot, typeInto } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
  ({ container, root } = mountRoot());
});
async function render(element: ReactElement) {
  await act(async () => root.render(element));
}
async function type(label: string, value: string) {
  const field = Array.from(container.querySelectorAll("label"))
    .find((item) => item.textContent?.trim() === label)
    ?.querySelector("input");
  expect(field).toBeDefined();
  await typeInto(field!, value);
}
async function submit() {
  await act(async () =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}
const request: SecureRequest = {
  method: "vault.save_login",
  epoch: "epoch",
  sessionId: "session",
  origin: "https://example.invalid",
  site: "example.invalid",
};
const card = (secure: SecureRequest = request, ownerId = "one") =>
  createElement(SecureRequestCard, {
    request: secure,
    requestId: "native-request",
    botId: "ranch",
    ownerId,
    title: "Save login",
    detail: "Native secure request",
  });
const vault: ProfileVault = {
  botId: "ranch",
  profile: "ranch",
  scope: "profile",
  owner: "Hermes",
  notice: "Native profile scope",
  items: [
    {
      id: "local-login",
      kind: "login",
      label: "Local",
      origin: "https://example.invalid",
      identifier: "someone",
      identifierType: "username",
      createdAt: "2026-10-01T12:00:00Z",
      backend: "local",
      hasOtp: false,
      canRemove: true,
    },
    {
      id: "external-login",
      kind: "login",
      label: "External",
      origin: "https://other.invalid",
      identifier: "another",
      identifierType: "username",
      createdAt: "2026-10-01T12:00:00Z",
      backend: "onepassword",
      hasOtp: false,
      canRemove: false,
    },
  ],
  sources: [
    {
      name: "local",
      displayName: "Hermes",
      enabled: true,
      needsUnlock: false,
      unlocked: true,
      installed: true,
      canToggle: false,
      canUnlock: false,
      canLock: false,
    },
  ],
};
it("sends a scoped login answer outside chat and clears fields before confirmation", async () => {
  let done!: (value: unknown) => void;
  vi.mocked(write).mockReturnValue(
    new Promise((resolve) => {
      done = resolve;
    }),
  );
  await render(card());
  await type("Username, email or phone", "someone");
  await type("Password", "  exact password  ");
  await submit();
  expect(write).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledWith("/bots/ranch/secure-requests/native-request", {
    epoch: "epoch",
    sessionId: "session",
    method: "vault.save_login",
    identifier: "someone",
    password: "  exact password  ",
  });
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  expect(localStorage.length).toBe(0);
  // Locked while sending: the identifier shows, the password field is empty behind a masked placeholder.
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.disabled).toBe(true);
  expect(container.querySelector<HTMLInputElement>("input:not([type=password])")!.value).toBe(
    "someone",
  );
  expect(container.textContent).toContain("Sending securely…");
  await act(async () => done({ status: "ok" }));
  expect(container.textContent).toContain("Login saved. The assistant is continuing.");
  expect(container.querySelector("form")).toBeNull();
});
it("cancels only the bound native request without submitting entered secrets", async () => {
  vi.mocked(write).mockResolvedValue({ status: "ok" });
  await render(card());
  await type("Password", "must-not-send");
  await click("Cancel request");
  expect(write).toHaveBeenCalledWith("/bots/ranch/secure-requests/native-request", {
    epoch: "epoch",
    sessionId: "session",
    method: "vault.save_login",
    cancel: true,
  });
});
it("blocks a reopened binding while its first answer is still in flight", async () => {
  let reject!: (reason: unknown) => void;
  vi.mocked(write).mockReturnValue(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  vi.mocked(api).mockResolvedValue({ attention: [{ id: "native-request", secure: request }] });
  await render(card());
  await type("Username, email or phone", "someone");
  await type("Password", "pending-secret");
  await submit();
  await render(createElement("div"));
  await render(card());
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.disabled).toBe(true);
  await submit();
  await click("Refresh request");
  expect(write).toHaveBeenCalledOnce();
  await act(async () => reject(new ApiError("definitive rejection", 400)));
  await click("Refresh request");
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.disabled).toBe(false);
});
it("never echoes secret-bearing errors or repeats an uncertain answer", async () => {
  vi.mocked(write).mockRejectedValue(new ApiError("upstream exposed must-not-display", 502));
  vi.mocked(api).mockResolvedValue({ attention: [{ id: "native-request", secure: request }] });
  await render(card());
  await type("Username, email or phone", "someone");
  await type("Password", "must-not-display");
  await submit();
  expect(container.textContent).not.toContain("must-not-display");
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  await submit();
  await click("Refresh request");
  await submit();
  expect(write).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledWith("/bots/ranch/conversation");
  expect(container.textContent).toContain("will not be submitted again");
  await render(createElement("div"));
  await render(card());
  await submit();
  expect(write).toHaveBeenCalledOnce();
  vi.mocked(api).mockResolvedValue({ attention: [] });
  await click("Refresh request");
  expect(container.textContent).toContain("no longer waiting");
});
it("fences old completions and clears fields when household identity changes", async () => {
  let done!: (value: unknown) => void;
  vi.mocked(write).mockReturnValue(
    new Promise((resolve) => {
      done = resolve;
    }),
  );
  await render(card());
  await type("Username, email or phone", "first");
  await type("Password", "first-secret");
  await submit();
  await render(card(request, "two"));
  await type("Password", "second-secret");
  await act(async () => done({ status: "ok" }));
  expect(container.textContent).not.toContain("Login saved");
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe(
    "second-secret",
  );
  await render(card({ ...request, sessionId: "new-session" }, "two"));
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
});
it("clears secure fields when the page is hidden without submitting anything", async () => {
  await render(card());
  await type("Password", "hidden-secret");
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  expect(write).not.toHaveBeenCalled();
});
it("preserves exact native environment values and labels their distinct storage", async () => {
  vi.mocked(write).mockResolvedValue({ status: "ok" });
  await render(
    card({
      method: "secret",
      epoch: "epoch",
      sessionId: "session",
      envVar: "EXAMPLE_API_KEY",
      prompt: "Enter key",
    }),
  );
  expect(container.textContent).toContain("separately from saved website logins");
  await type("Secret value", " exact key ");
  await submit();
  expect(write).toHaveBeenCalledWith("/bots/ranch/secure-requests/native-request", {
    epoch: "epoch",
    sessionId: "session",
    method: "secret",
    value: " exact key ",
  });
});
it("adds a login through the dedicated vault route and requires review after uncertainty", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  vi.mocked(write).mockRejectedValue(new ApiError("password leaked upstream", 502));
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Add login");
  await type("Label", "Ranch account");
  await type("Website address", "https://example.invalid");
  await type("Email", "ranch@example.invalid");
  await type("Password", "private-password");
  await submit();
  expect(write).toHaveBeenCalledWith("/bots/ranch/vault/logins", {
    label: "Ranch account",
    origin: "https://example.invalid",
    identifierType: "email",
    identifier: "ranch@example.invalid",
    password: "private-password",
  });
  expect(container.textContent).not.toContain("leaked upstream");
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  expect(document.activeElement).toBe(button("Reload logins"));
  expect(
    document.getElementById(button("Reload logins").getAttribute("aria-describedby")!)?.textContent,
  ).toContain("Secret fields have been cleared");
  await submit();
  expect(write).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("WildBots could not confirm this change");
  await click("Reload logins");
  expect(api).toHaveBeenCalledTimes(2);
  expect(localStorage.length).toBe(0);
  expect(container.textContent).not.toContain("WildBots could not confirm this change");
  expect(button("Add login").disabled).toBe(false);
  expect(document.activeElement).toBe(button("Reload logins"));
});
it("requires local deletion confirmation and leaves external entries to their owner", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  vi.mocked(write).mockImplementation(async () => {
    vi.mocked(api).mockResolvedValue({
      ...vault,
      items: vault.items.filter((item) => item.id !== "local-login"),
    });
    return { removed: true };
  });
  await render(createElement(VaultPanel, { botId: "ranch" }));
  expect(container.querySelectorAll(".vault-entry button")).toHaveLength(2);
  expect(
    Array.from(container.querySelectorAll(".vault-entry button")).map((b) => b.textContent),
  ).toEqual(["Edit", "Remove..."]);
  await click("Remove...");
  expect(write).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button("Keep login"));
  expect(
    document.getElementById(button("Keep login").getAttribute("aria-describedby")!)?.textContent,
  ).toContain("Local");
  await click("Keep login");
  expect(document.activeElement).toBe(button("Remove..."));
  await click("Remove...");
  await click("Remove login");
  expect(write).toHaveBeenCalledWith("/bots/ranch/vault/logins/local-login", {}, "DELETE");
  expect(document.activeElement).toBe(button("Add login"));
});
it("keeps the password when a website page was entered instead of an origin", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Add login");
  await type("Website address", "https://example.invalid/login?next=account");
  await type("Password", "preserved-password");
  await submit();
  expect(write).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe(
    "preserved-password",
  );
  expect(container.textContent).toContain("through the hostname");
});
const explicit: SecureRequest = {
  ...request,
  origin: "https://kvm.example.invalid",
  site: "kvm.example.invalid",
  explicit: {
    label: "Comet KVM",
    purpose: "Check the server console.",
    profile: "patch",
    requestedBy: { id: "one", name: "One" },
  },
};
const explicitCard = (ownerId = "one", secure = explicit) =>
  createElement(SecureRequestCard, {
    request: secure,
    requestId: "native-request",
    botId: "patch",
    ownerId,
    title: "Hermes asks to save a login",
    detail: "Check first",
    assistantName: "Patch",
  });
it("shows an address-only login's destination, reason, storage and boundary, and repeats the destination it showed", async () => {
  vi.mocked(write).mockResolvedValue({ status: "ok" });
  await render(explicitCard());
  for (const text of [
    "https://kvm.example.invalid",
    "WildBots has not opened or checked it",
    "Comet KVM",
    "Patch (patch) for One",
    "Check the server console.",
    "encrypted WildBots vault",
    "never the password",
    "tools running on the WildBots server",
  ])
    expect(container.textContent).toContain(text);
  expect(container.textContent).not.toContain("does not use HTTPS");
  await type("Username, email or phone", "kvm-admin");
  await type("Password", "explicit-secret");
  await submit();
  expect(write).toHaveBeenCalledWith("/bots/patch/secure-requests/native-request", {
    epoch: "epoch",
    sessionId: "session",
    method: "vault.save_login",
    identifier: "kvm-admin",
    password: "explicit-secret",
    origin: "https://kvm.example.invalid",
  });
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect(localStorage.length + sessionStorage.length).toBe(0);
});
it("lets only the requesting member answer or cancel an address-only login", async () => {
  await render(explicitCard("two"));
  expect(container.textContent).toContain(
    "Waiting for One. Only they can save or cancel this login.",
  );
  expect(container.querySelector("form")).toBeNull();
  expect(container.querySelector('input[type="password"]')).toBeNull();
  await render(
    explicitCard("two", {
      ...explicit,
      explicit: { ...explicit.explicit!, requestedBy: { id: "gone" } },
    }),
  );
  expect(container.textContent).toContain("Waiting for the household member who started this task");
  expect(write).not.toHaveBeenCalled();
});
it("warns that an http destination does not use HTTPS and cancels without the destination", async () => {
  vi.mocked(write).mockResolvedValue({ status: "ok" });
  await render(
    explicitCard("one", {
      ...explicit,
      origin: "http://10.0.0.5",
      explicit: { ...explicit.explicit!, requestedBy: undefined },
    }),
  );
  expect(container.textContent).toContain("This address does not use HTTPS.");
  await type("Password", "never-sent");
  await click("Cancel request");
  expect(write).toHaveBeenCalledWith("/bots/patch/secure-requests/native-request", {
    epoch: "epoch",
    sessionId: "session",
    method: "vault.save_login",
    cancel: true,
  });
});

it("focuses the add form, matches the identifier label, and returns to Add login on cancel", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Add login");
  expect(button("Add login").getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement?.getAttribute("placeholder")).toBe("Ranch supply account");
  const select = container.querySelector("select")!;
  await act(async () => {
    select.value = "phone";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await type("Phone", "555-0100");
  await click("Cancel");
  expect(document.activeElement).toBe(button("Add login"));
  expect(button("Add login").getAttribute("aria-expanded")).toBe("false");
});
it("opens one source unlock form, clears its secret on cancel and restores focus", async () => {
  const source = {
    name: "onepassword" as const,
    displayName: "1Password",
    enabled: true,
    needsUnlock: true,
    unlocked: false,
    installed: true,
    canToggle: true,
    canUnlock: true,
    canLock: false,
  };
  vi.mocked(api).mockResolvedValue({ ...vault, sources: [source] });
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Unlock");
  expect(
    Array.from(container.querySelectorAll("button")).some((item) => item.textContent === "Unlock"),
  ).toBe(false);
  const field = container.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(document.activeElement).toBe(field);
  await type("Master password", "do-not-retain");
  await click("Cancel");
  expect(document.activeElement).toBe(button("Unlock"));
  await click("Unlock");
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  expect(write).not.toHaveBeenCalled();
});

it("focuses the same source's Lock control after a successful unlock", async () => {
  const source = {
    name: "onepassword" as const,
    displayName: "1Password",
    enabled: true,
    needsUnlock: true,
    unlocked: false,
    installed: true,
    canToggle: true,
    canUnlock: true,
    canLock: false,
  };
  vi.mocked(api).mockResolvedValue({ ...vault, sources: [source] });
  vi.mocked(write).mockImplementation(async (path) => {
    const unlocked = !path.endsWith("/lock");
    vi.mocked(api).mockResolvedValue({
      ...vault,
      sources: [{ ...source, unlocked, canUnlock: !unlocked, canLock: unlocked }],
    });
    return { unlocked };
  });
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Unlock");
  await type("Master password", "synthetic-master");
  await submit();
  expect(write).toHaveBeenCalledExactlyOnceWith("/bots/ranch/vault/sources/onepassword/unlock", {
    password: "synthetic-master",
  });
  expect(document.activeElement).toBe(button("Lock"));
  expect(container.querySelector('input[type="password"]')).toBeNull();
  await click("Lock");
  expect(document.activeElement).toBe(button("Unlock"));
  expect(write).toHaveBeenLastCalledWith("/bots/ranch/vault/sources/onepassword/lock", {});
});
it("shows the reload recovery beside a failed unlock and clears the secret without retrying", async () => {
  const source = {
    name: "onepassword" as const,
    displayName: "1Password",
    enabled: true,
    needsUnlock: true,
    unlocked: false,
    installed: true,
    canToggle: true,
    canUnlock: true,
    canLock: false,
  };
  vi.mocked(api).mockResolvedValue({ ...vault, sources: [source] });
  vi.mocked(write).mockRejectedValue(new ApiError("do-not-echo-secret", 502));
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Unlock");
  await type("Master password", "do-not-echo-secret");
  await submit();
  expect(document.activeElement).toBe(button("Reload logins"));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Reload and review");
  expect(container.textContent).not.toContain("do-not-echo-secret");
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  await submit();
  expect(write).toHaveBeenCalledOnce();
});

it("reports definite 4xx vault rejections and clears secrets without locking the panel", async () => {
  const source = {
    name: "onepassword" as const,
    displayName: "1Password",
    enabled: true,
    needsUnlock: true,
    unlocked: false,
    installed: true,
    canToggle: true,
    canUnlock: true,
    canLock: false,
  };
  vi.mocked(api).mockResolvedValue({ ...vault, sources: [source] });
  vi.mocked(write)
    .mockRejectedValueOnce(new ApiError("Incorrect master password.", 400))
    .mockResolvedValueOnce({ unlocked: true });
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Unlock");
  await type("Master password", "wrong-secret");
  await submit();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Incorrect master password. Secret fields have been cleared.",
  );
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  // Panel is not locked: a corrected submission proceeds without forcing a reload.
  await type("Master password", "right-secret");
  await submit();
  expect(write).toHaveBeenCalledTimes(2);
});

it("still locks the vault panel on ambiguous 409 conflicts until reloaded", async () => {
  const source = {
    name: "onepassword" as const,
    displayName: "1Password",
    enabled: true,
    needsUnlock: true,
    unlocked: false,
    installed: true,
    canToggle: true,
    canUnlock: true,
    canLock: false,
  };
  vi.mocked(api).mockResolvedValue({ ...vault, sources: [source] });
  vi.mocked(write).mockRejectedValue(new ApiError("Vault state changed concurrently.", 409));
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Unlock");
  await type("Master password", "secret");
  await submit();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Reload and review");
  await submit();
  expect(write).toHaveBeenCalledOnce();
});

it("trims website origins, submits optional authenticator secrets, and clears them on hide", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  vi.mocked(write).mockResolvedValue({ id: "vault_new" });
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Add login");
  await type("Label", "  Farm Portal  ");
  await type("Website address", "  https://portal.example.invalid  ");
  await type("Email", "  owner@example.invalid  ");
  await type("Password", "portal-secret-pw");
  await type("Authenticator secret (optional)", "  JBSWY3DPEHPK3PXP  ");
  // Page hide clears both password and authenticator secret without submitting.
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  const pwFields = Array.from(
    container.querySelectorAll<HTMLInputElement>('input[type="password"]'),
  );
  expect(pwFields).toHaveLength(2);
  expect(pwFields.every((field) => field.value === "")).toBe(true);
  expect(write).not.toHaveBeenCalled();

  await type("Password", "portal-secret-pw");
  await type("Authenticator secret (optional)", "  JBSWY3DPEHPK3PXP  ");
  await submit();
  expect(write).toHaveBeenCalledWith("/bots/ranch/vault/logins", {
    label: "Farm Portal",
    origin: "https://portal.example.invalid",
    identifierType: "email",
    identifier: "owner@example.invalid",
    password: "portal-secret-pw",
    otpSecret: "JBSWY3DPEHPK3PXP",
  });
});

it("manages named assistant secrets with inline validation and removal confirmation", async () => {
  const withSecret: ProfileVault = {
    ...vault,
    secrets: [
      {
        name: "WEATHER_API_KEY",
        createdAt: "2026-11-27T12:00:00Z",
        updatedAt: "2026-11-27T12:00:00Z",
        canRemove: true,
      },
    ],
  };
  vi.mocked(api).mockResolvedValueOnce(vault).mockResolvedValueOnce(withSecret);
  vi.mocked(write).mockResolvedValue({ name: "WEATHER_API_KEY" });
  await render(createElement(VaultPanel, { botId: "ranch" }));
  expect(container.textContent).toContain(
    "No saved API keys or custom secrets for this assistant.",
  );

  await click("Add secret");
  await type("Secret name", "bad name!");
  expect(container.textContent).toContain("letters, numbers, dots, dashes, and underscores");
  expect(button("Save secret").disabled).toBe(true);

  await type("Secret name", "  WEATHER_API_KEY  ");
  await type("Secret value", "sk-secret-value-123");
  expect(button("Save secret").disabled).toBe(false);
  await submit();
  expect(write).toHaveBeenCalledWith("/bots/ranch/vault/secrets", {
    name: "WEATHER_API_KEY",
    value: "sk-secret-value-123",
  });
  expect(container.textContent).toContain("WEATHER_API_KEY");

  // Confirm removal of the saved secret.
  vi.mocked(api).mockResolvedValueOnce(vault);
  vi.mocked(write).mockResolvedValueOnce({ removed: true });
  const removeButtons = Array.from(container.querySelectorAll("button")).filter(
    (item) => item.textContent === "Remove...",
  );
  expect(removeButtons).toHaveLength(2);
  await act(async () => removeButtons[1]!.click());
  expect(container.textContent).toContain("Remove secret WEATHER_API_KEY from WildBots?");
  await click("Remove secret");
  expect(write).toHaveBeenLastCalledWith("/bots/ranch/vault/secrets/WEATHER_API_KEY", {}, "DELETE");
});

const FIVE_MINUTES = 5 * 60_000;
const withTimers = async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
};
afterEach(() => {
  vi.useRealTimers();
});

it("disables Add login, Add secret and Reload while the view is locked, and drops half-done work", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Add login");
  await type("Label", "Feed store");
  await click("Lock view");
  for (const name of ["Add login", "Add secret", "Reload logins"])
    expect(button(name).disabled, name).toBe(true);
  // Nothing is waiting behind the hidden view, so showing it again starts clean.
  await click("Show vault");
  expect(container.querySelector("form")).toBeNull();
  expect(button("Add login").getAttribute("aria-expanded")).toBe("false");
  expect(button("Add login").disabled).toBe(false);
});

it("locks after five idle minutes, but typing starts the five minutes over", async () => {
  await withTimers();
  vi.mocked(api).mockResolvedValue(vault);
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Add login");
  await act(async () => vi.advanceTimersByTime(FIVE_MINUTES - 1_000));
  await type("Label", "Feed store");
  await act(async () => vi.advanceTimersByTime(FIVE_MINUTES - 1_000));
  expect(container.querySelector("form"), "the edit survived the first deadline").not.toBeNull();
  expect(container.textContent).not.toContain("Vault entries are hidden for privacy");
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(container.textContent).toContain("Vault entries are hidden for privacy");
  expect(container.querySelector("form")).toBeNull();
});

it("tells secrets with one name apart by backend and scope", async () => {
  const same = {
    name: "API_KEY",
    createdAt: "2026-11-27T12:00:00Z",
    updatedAt: "2026-11-27T12:00:00Z",
    canRemove: true,
  };
  const shared: ProfileVault = {
    ...vault,
    secrets: [
      { ...same, scope: "bot", backend: "local" },
      { ...same, scope: "household", backend: "local" },
      { ...same, scope: "household", backend: "headnet" },
    ],
  };
  expect(new Set(shared.secrets!.map(secretKey)).size).toBe(3);
  vi.mocked(api).mockResolvedValue(shared);
  await render(createElement(VaultPanel, { botId: "ranch" }));
  const removers = () =>
    Array.from(container.querySelectorAll("button")).filter(
      (item) => item.textContent === "Remove...",
    );
  // The login's Remove... comes first; the three secrets follow.
  await act(async () => removers()[2]!.click());
  // Only the one chosen asks for confirmation.
  expect(container.querySelectorAll(".vault-remove-confirmation")).toHaveLength(1);
  expect(container.textContent).toContain("Remove secret API_KEY from WildBots?");
  expect(removers()).toHaveLength(3);
});

it("returns focus to the Edit button when an edit is cancelled", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Edit");
  expect(container.querySelector("form")).not.toBeNull();
  await click("Cancel");
  expect(document.activeElement).toBe(button("Edit"));
});

it("returns focus to the Edit button after a saved edit", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  vi.mocked(write).mockResolvedValue({});
  await render(createElement(VaultPanel, { botId: "ranch" }));
  await click("Edit");
  await submit();
  expect(write).toHaveBeenCalled();
  expect(document.activeElement).toBe(button("Edit"));
});
