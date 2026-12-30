// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../../src/client-api";
import { SecureRequestCard } from "../../src/components/SecureRequestCard";
import { secretKey, VaultPanel } from "../../src/components/VaultPanel";
import { newOriginNeedsPassword } from "../../src/shared/vault";
import type { ProfileVault, SecureRequest } from "../../src/shared/vault";
import { button, click, mountRoot, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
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
  owner: "WildBots",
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
      backend: "headnet",
      hasOtp: false,
      canRemove: false,
    },
  ],
  sources: [
    {
      name: "local",
      displayName: "This computer",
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
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
  expect(container.textContent).toContain("Assistant: Ranch Hand.");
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
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
const explicitCard = (ownerId = "one", secure: SecureRequest = explicit) =>
  createElement(SecureRequestCard, {
    request: secure,
    requestId: "native-request",
    botId: "patch",
    ownerId,
    title: "Patch asks to save a login",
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
      explicit: (({ requestedBy: _, ...rest }) => rest)(explicit.explicit!),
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

it("shows the address a code will be entered on and labels the assistant's own words", async () => {
  const code: SecureRequest = {
    method: "vault.code",
    epoch: "epoch",
    sessionId: "session",
    origin: "https://login.bank.invalid",
    site: "login.bank.invalid",
    description: "Grocery pickup",
    hint: "Sent by text",
    requestedBy: { id: "one", name: "One" },
  };
  await render(explicitCard("one", code));
  for (const text of [
    "Website: https://login.bank.invalid",
    "The assistant's description: Grocery pickup",
    "The assistant says: Sent by text",
  ])
    expect(container.textContent).toContain(text);
  expect(container.querySelector('input[type="password"]')).not.toBeNull();

  await render(explicitCard("two", code));
  expect(container.textContent).toContain(
    "Waiting for One. Only they can enter or cancel this code.",
  );
  expect(container.querySelector("form")).toBeNull();
});

it("focuses the add form, matches the identifier label, and returns to Add login on cancel", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
it("trims website origins, submits optional authenticator secrets, and clears them on hide", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  vi.mocked(write).mockResolvedValue({ id: "vault_new" });
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
  expect(write).toHaveBeenLastCalledWith(
    "/bots/ranch/vault/secrets/WEATHER_API_KEY?scope=bot",
    {},
    "DELETE",
  );
});

it("always sends explicit scope=bot and canonical secret id when removing a secret", async () => {
  const withIds: ProfileVault = {
    ...vault,
    items: [],
    secrets: [
      {
        id: "sec-bot-1",
        name: "API_TOKEN",
        createdAt: "2026-11-27T12:00:00Z",
        updatedAt: "2026-11-27T12:00:00Z",
        scope: "bot",
        canRemove: true,
      },
      {
        id: "sec-hh-2",
        name: "API_TOKEN",
        createdAt: "2026-11-27T12:00:00Z",
        updatedAt: "2026-11-27T12:00:00Z",
        scope: "household",
        canRemove: true,
      },
    ],
  };
  vi.mocked(api).mockResolvedValue(withIds);
  vi.mocked(write).mockResolvedValue({ removed: true });
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
  const removeButtons = Array.from(container.querySelectorAll("button")).filter(
    (item) => item.textContent === "Remove...",
  );
  expect(removeButtons).toHaveLength(2);
  await act(async () => removeButtons[0]!.click());
  await click("Remove secret");
  expect(write).toHaveBeenLastCalledWith(
    "/bots/ranch/vault/secrets/API_TOKEN?scope=bot&id=sec-bot-1",
    {},
    "DELETE",
  );
  const removeButtonsAfter = Array.from(container.querySelectorAll("button")).filter(
    (item) => item.textContent === "Remove...",
  );
  await act(async () => removeButtonsAfter[1]!.click());
  await click("Remove secret");
  expect(write).toHaveBeenLastCalledWith(
    "/bots/ranch/vault/secrets/API_TOKEN?scope=household&id=sec-hh-2",
    {},
    "DELETE",
  );
});

const FIVE_MINUTES = 5 * 60_000;
const withTimers = async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
};

it("disables Add login, Add secret and Reload while the view is locked, and drops half-done work", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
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
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
  await click("Edit");
  expect(container.querySelector("form")).not.toBeNull();
  await click("Cancel");
  expect(document.activeElement).toBe(button("Edit"));
});

it("returns focus to the Edit button after a saved edit", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  vi.mocked(write).mockResolvedValue({});
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
  await click("Edit");
  await submit();
  expect(write).toHaveBeenCalled();
  expect(document.activeElement).toBe(button("Edit"));
});

it("asks for a password again when an edit moves a login to another website", async () => {
  vi.mocked(api).mockResolvedValue(vault);
  vi.mocked(write).mockResolvedValue({});
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));
  await click("Edit");
  const optional = "New password (leave blank to keep current)";
  await type("Website address", "https://EXAMPLE.invalid/");
  await type(optional, "");
  expect(button("Update login").disabled).toBe(false);

  await type("Website address", "https://moved.invalid");
  expect(container.textContent).toContain(newOriginNeedsPassword);
  expect(button("Update login").disabled).toBe(true);
  await type("Password for the new website", "entered-again");
  await submit();
  expect(vi.mocked(write).mock.calls[0]![1]).toMatchObject({
    origin: "https://moved.invalid",
    password: "entered-again",
  });
});

it("moves focus into the new form across mode switches and returns to that form's own trigger on close", async () => {
  const withSecret: ProfileVault = {
    ...vault,
    items: [
      ...vault.items,
      {
        id: "second-login",
        kind: "login",
        label: "Second",
        origin: "https://second.invalid",
        identifier: "second",
        identifierType: "username",
        createdAt: "2026-10-01T12:00:00Z",
        backend: "local",
        hasOtp: false,
        canRemove: true,
      },
    ],
    secrets: [
      {
        name: "API_TOKEN",
        scope: "bot",
        backend: "local",
        createdAt: "2026-10-01T12:00:00Z",
        updatedAt: "2026-10-01T12:00:00Z",
        canRemove: true,
      },
    ],
  };
  vi.mocked(api).mockResolvedValue(withSecret);
  await render(createElement(VaultPanel, { name: "Ranch Hand", botId: "ranch" }));

  const firstFormInput = () => container.querySelector<HTMLInputElement>("form input")!;
  const edits = () =>
    Array.from(container.querySelectorAll("button")).filter((item) => item.textContent === "Edit");
  const removers = () =>
    Array.from(container.querySelectorAll("button")).filter(
      (item) => item.textContent === "Remove...",
    );

  // Add login -> Edit: focus lands in Edit form, not back on Add login; Cancel returns to Edit.
  await click("Add login");
  expect(document.activeElement).toBe(firstFormInput());
  await act(async () => edits()[0]!.click());
  expect(document.activeElement).toBe(firstFormInput());
  expect(document.activeElement).not.toBe(button("Add login"));
  await click("Cancel");
  expect(document.activeElement).toBe(edits()[0]);

  // Add secret -> Edit: focus lands in Edit form, not back on Add secret; Cancel returns to Edit.
  await click("Add secret");
  expect(document.activeElement).toBe(firstFormInput());
  await act(async () => edits()[0]!.click());
  expect(document.activeElement).toBe(firstFormInput());
  expect(document.activeElement).not.toBe(button("Add secret"));
  await click("Cancel");
  expect(document.activeElement).toBe(edits()[0]);

  // Remove login 1 -> Edit login 2: focus lands in Edit form, not on Remove...; Cancel returns to Edit 2.
  await act(async () => removers()[0]!.click());
  expect(document.activeElement).toBe(button("Keep login"));
  await act(async () => edits()[0]!.click());
  expect(document.activeElement).toBe(firstFormInput());
  await click("Cancel");
  expect(document.activeElement).toBe(edits()[1]);

  // Remove secret -> Edit: focus lands in Edit form, not on Remove...; Cancel returns to Edit.
  await act(async () => removers()[2]!.click());
  expect(document.activeElement).toBe(button("Keep secret"));
  await act(async () => edits()[0]!.click());
  expect(document.activeElement).toBe(firstFormInput());
  await click("Cancel");
  expect(document.activeElement).toBe(edits()[0]);

  // Edit -> Add login: focus lands in Add login form; Cancel returns to Add login.
  await act(async () => edits()[0]!.click());
  await click("Add login");
  expect(document.activeElement).toBe(firstFormInput());
  await click("Cancel");
  expect(document.activeElement).toBe(button("Add login"));

  // Edit -> Add secret: focus lands in Add secret form; Cancel returns to Add secret.
  await act(async () => edits()[0]!.click());
  await click("Add secret");
  expect(document.activeElement).toBe(firstFormInput());
  await click("Cancel");
  expect(document.activeElement).toBe(button("Add secret"));

  // Field validation errors are linked via aria-describedby.
  await click("Add login");
  await type("Website address", "not-a-url");
  const originInput = Array.from(container.querySelectorAll("label"))
    .find((item) => item.textContent?.trim() === "Website address")!
    .querySelector("input")!;
  const describedBy = originInput.getAttribute("aria-describedby");
  expect(describedBy).toBeTruthy();
  expect(document.getElementById(describedBy!)?.textContent).toContain("https://example.com");
});
it("lets only the requesting member answer or cancel a secret", async () => {
  const secret: SecureRequest = {
    method: "secret",
    epoch: "epoch",
    sessionId: "session",
    envVar: "WEATHER_KEY",
    prompt: "Weather API key",
    requestedBy: { id: "one", name: "One" },
  };
  await render(card(secret, "two"));
  expect(container.textContent).toContain(
    "Waiting for One. Only they can enter or cancel this secret.",
  );
  expect(container.querySelector("form")).toBeNull();
  await render(card(secret, "one"));
  expect(container.querySelector('input[type="password"]')).not.toBeNull();
});
